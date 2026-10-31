#!/usr/bin/env node
/**
 * 模拟 ComfyUI 测试厂商(独立 mock 服务器,零 npm 依赖)
 *
 * 模拟真实 ComfyUI 的任务面:
 *   POST /prompt          提交工作流 → { prompt_id, number }
 *   GET  /history/:id     任务记录(未完成 404;完成带 outputs;被中断 status_str=error)
 *   GET  /history         全部已完成记录
 *   DEL  /history/:id     删除记录(模拟"取消并清除")
 *   POST /history/delete  { delete: [ids] } 批量删除
 *   GET  /queue           { queue_running, queue_pending }(串行队列,同真实 ComfyUI)
 *   POST /interrupt       中断当前执行任务(execution_interrupted)
 *   POST /upload/image    参考图/参考视频上传(仅回显文件名,不落盘)
 *   GET  /view?filename=  产物下载:PNG 实时渲染(当前时间),MP4 单帧文字视频
 *   GET  /system_stats    健康检查
 *   GET  /object_info*    恒 404(未装自定义节点 → 后端走降级路径)
 *
 * 与真实服务器的差异:
 *   - "采样" 用固定延迟代替(图片 MOCK_IMAGE_DELAY_MS,视频 MOCK_VIDEO_DELAY_MS,
 *     另加 0~2s 按任务号错开,批量任务不会同一瞬间完成,便于排查占位错配)
 *   - 产物不来自工作流执行,由 render.py 实时渲染,画面带提交提示词/时间/参考附件
 *
 * 用法: COMFYUI_BASE_URL=http://127.0.0.1:8188 node test-vendor/server.js
 */
'use strict';

const http = require('http');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const PORT = Number(process.env.PORT || 8188);
const IMAGE_DELAY_MS = Number(process.env.MOCK_IMAGE_DELAY_MS || 6000);
const VIDEO_DELAY_MS = Number(process.env.MOCK_VIDEO_DELAY_MS || 12000);
const DATA_DIR = process.env.MOCK_DATA_DIR
  ? path.resolve(process.env.MOCK_DATA_DIR)
  : path.join(__dirname, 'data');
const PYTHON = process.env.PYTHON_PATH || 'python3';
const FFMPEG = process.env.FFMPEG_PATH || 'ffmpeg';
/** 单帧视频的帧数:1 = 严格单帧;部分播放器对 1 帧 mp4 兼容性差时可调大(视觉仍是静帧) */
const VIDEO_FRAMES = Math.max(1, Number(process.env.MOCK_VIDEO_FRAMES || 1));

fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(path.join(DATA_DIR, 'video'), { recursive: true });

/** @type {Map<string, Task>} */
const tasks = new Map();
/** MiniMax Context-IR 模拟任务(task_id → {prompt, fail, finishAt}) */
const irTasks = new Map();
/** OpenH3-IR sidecar 资产库(sha → 字节数;内容寻址,模拟幂等去重语义) */
const h3irAssets = new Map();
let queueCounter = 0;

/** 任务持久化:与真实 ComfyUI 一致,重启后 history 产物仍可下载
 * (衍生片段以上一片段视频为参考,URL 跨重启有效才能接续) */
const TASKS_FILE = path.join(DATA_DIR, 'tasks.json');
function saveTasks() {
  try {
    fs.writeFileSync(TASKS_FILE, JSON.stringify({
      queueCounter,
      tasks: [...tasks.values()],
    }));
  } catch (e) {
    console.warn(`[mock] 任务持久化失败: ${e.message}`);
  }
}
function loadTasks() {
  try {
    if (!fs.existsSync(TASKS_FILE)) return;
    const raw = JSON.parse(fs.readFileSync(TASKS_FILE, 'utf-8'));
    queueCounter = raw.queueCounter || 0;
    for (const task of raw.tasks || []) {
      // 重启前未完成的任务一律按中断结算(真实服务器重启同样丢失执行状态)
      if (task.status === 'queued' || task.status === 'running') {
        task.status = 'error';
        task.error = 'execution_interrupted';
      }
      tasks.set(task.prompt_id, task);
    }
    console.log(`[mock] 已恢复 ${tasks.size} 条历史任务记录`);
  } catch (e) {
    console.warn(`[mock] 任务恢复失败(按空历史启动): ${e.message}`);
  }
}
loadTasks();

/**
 * @typedef {Object} Task
 * @property {string} prompt_id
 * @property {number} number          队列序号
 * @property {'image'|'video'} kind
 * @property {string} prompt          提取的提示词
 * @property {number} width
 * @property {number} height
 * @property {string[]} refs          参考附件文件名
 * @property {number} submittedAt     提交时间戳
 * @property {number} startAt         开始执行时间戳(串行队列排到了才执行)
 * @property {number} finishAt        完成时间戳
 * @property {'queued'|'running'|'success'|'error'} status
 * @property {string} [error]
 * @property {string} [filename]      产物文件名
 */

/** 从工作流 JSON 提取展示参数(提示词/尺寸/参考附件/类型) */
function analyzeWorkflow(workflow) {
  const nodes = Object.values(workflow || {});
  const kind = nodes.some((n) => String(n.class_type || '').includes('SaveVideo'))
    ? 'video'
    : 'image';

  let prompt = '';
  let width = 960;
  let height = kind === 'video' ? 544 : 544;
  const refs = [];

  for (const node of nodes) {
    const inputs = node.inputs || {};
    // 提示词:取名为 prompt 的输入里最长字符串;兜底取全工作流最长字符串
    for (const [key, value] of Object.entries(inputs)) {
      if (typeof value === 'string' && key === 'prompt' && value.length > prompt.length) {
        prompt = value;
      }
      if (key === 'width' && Number.isFinite(Number(value))) width = Number(value);
      if (key === 'height' && Number.isFinite(Number(value))) height = Number(value);
      if (key === 'image' && typeof value === 'string') refs.push(value);
      if (key === 'file' && typeof value === 'string') refs.push(value);
    }
  }
  if (!prompt) {
    const allStrings = [];
    for (const node of nodes) {
      for (const value of Object.values(node.inputs || {})) {
        if (typeof value === 'string') allStrings.push(value);
      }
    }
    allStrings.sort((a, b) => b.length - a.length);
    prompt = allStrings[0] || '';
  }
  return { kind, prompt, width, height, refs };
}

/** ComfyUI 串行执行:新任务的开始时间 = max(now, 前一任务完成时间) */
function planSchedule(kind, now) {
  let maxFinish = now;
  for (const task of tasks.values()) {
    if (task.status === 'queued' || task.status === 'running') {
      maxFinish = Math.max(maxFinish, task.finishAt);
    }
  }
  const base = kind === 'video' ? VIDEO_DELAY_MS : IMAGE_DELAY_MS;
  const jitter = (queueCounter % 5) * 400 + crypto.randomInt(0, 800);
  const duration = base + jitter;
  return { startAt: maxFinish, finishAt: maxFinish + duration, duration };
}

function fmtTs(ms) {
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

/** 任务推进:到期自动从队列转入 history(success) */
function reap() {
  const now = Date.now();
  for (const task of tasks.values()) {
    if (task.status === 'queued' && now >= task.startAt) task.status = 'running';
    if ((task.status === 'running' || task.status === 'queued') && now >= task.finishAt) {
      task.status = 'success';
      saveTasks();
    }
  }
}

/** history 记录(ComfyUI 形态;outputs 的 images/gifs 键名与真实服务器一致) */
function historyEntry(task) {
  const subfolder = 'shotlib';
  if (task.status === 'error') {
    return {
      prompt: {},
      status: {
        status_str: 'error',
        completed: false,
        messages: [
          ['execution_error', { exception_message: task.error || 'execution_interrupted' }],
        ],
      },
    };
  }
  const file = { filename: task.filename, subfolder, type: 'output' };
  return {
    prompt: {},
    outputs: task.kind === 'video' ? { save_video: { gifs: [file] } } : { save: { images: [file] } },
    status: { status_str: 'success', completed: true },
  };
}

function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json' });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

/** 用 render.py 实时渲染 PNG(渲染时刻 = 当前时刻) */
function renderPng(task, outPath) {
  const args = [
    path.join(__dirname, 'render.py'),
    '--out', outPath,
    '--width', String(task.width),
    '--height', String(task.height),
    '--prompt', task.prompt,
    '--submitted-at', fmtTs(task.submittedAt),
    '--render-at', fmtTs(Date.now()),
    '--task-id', task.prompt_id,
    '--kind', task.kind,
  ];
  for (const ref of task.refs) args.push('--ref', ref);
  execFileSync(PYTHON, args, { stdio: ['ignore', 'ignore', 'inherit'] });
}

/** 视频:单帧文字视频(1 帧画面重复 VIDEO_FRAMES 次,视觉等同静帧) */
function ensureVideoFile(task) {
  // filename 带 shotlib/ 前缀(与真实服务器一致),落盘时摊平为纯文件名
  const flatName = task.filename.replace(/\//g, '_');
  const videoPath = path.join(DATA_DIR, 'video', flatName);
  if (fs.existsSync(videoPath)) return videoPath;
  const framePath = path.join(DATA_DIR, 'video', `${task.prompt_id}_frame.png`);
  try {
    renderPng(task, framePath);
    fs.mkdirSync(path.dirname(videoPath), { recursive: true });
    execFileSync(FFMPEG, [
      '-y', '-hide_banner', '-loglevel', 'error',
      '-loop', '1', '-i', framePath,
      '-r', String(VIDEO_FRAMES), '-frames:v', String(VIDEO_FRAMES),
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-movflags', '+faststart',
      videoPath,
    ], { stdio: ['ignore', 'ignore', 'inherit'] });
    return videoPath;
  } finally {
    fs.rmSync(framePath, { force: true });
  }
}

/** 图片:不落盘缓存,每次 /view 都实时渲染(时间戳即证明) */
function serveView(req, res, url) {
  const filename = url.searchParams.get('filename') || '';
  let task = [...tasks.values()].find((t) => t.filename === filename);
  if (!task) {
    // 历史死链自愈:任务元数据已丢(早期 mock 未持久化/数据被清理)但业务侧仍持有该 URL——
    // 真实 ComfyUI 的 output 目录文件不会凭空消失,测试厂商对齐该行为:
    // 按文件名合成一个占位任务,画面标注「历史产物补渲染」,让衍生链条不用重生成即可继续
    const isVideo = filename.endsWith('.mp4');
    task = {
      prompt_id: `recovered_${filename}`,
      number: 0,
      kind: isVideo ? 'video' : 'image',
      prompt: '(历史产物,任务元数据已丢失,补渲染)',
      width: 832,
      height: isVideo ? 480 : 480,
      refs: [],
      submittedAt: Date.now(),
      startAt: 0,
      finishAt: 0,
      status: 'success',
      filename,
    };
    console.log(`[mock] 历史死链补渲染: ${filename}`);
  }
  if (task.status !== 'success') {
    sendJson(res, 404, { error: `文件不存在或任务未完成: ${filename}` });
    return;
  }
  try {
    if (filename.endsWith('.mp4')) {
      const videoPath = ensureVideoFile(task);
      const stat = fs.statSync(videoPath);
      res.writeHead(200, {
        'Content-Type': 'video/mp4',
        'Content-Length': stat.size,
      });
      fs.createReadStream(videoPath).pipe(res);
    } else {
      const tmp = path.join(DATA_DIR, `view_${task.prompt_id}.png`);
      renderPng(task, tmp);
      const buf = fs.readFileSync(tmp);
      fs.rmSync(tmp, { force: true });
      res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': buf.length });
      res.end(buf);
    }
  } catch (err) {
    sendJson(res, 500, { error: `渲染失败: ${err.message}` });
  }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://127.0.0.1:${PORT}`);
  const method = req.method || 'GET';
  reap();

  // MiniMax Context-IR 模拟:配合 MINIMAX_API_BASE 指向本 mock,无 Key 验证后端本地 IR 链路。
  // MOCK_IR_DELAY_MS 默认 4000(模拟真实 20~40s 的加速版);MOCK_IR_FAIL=1 时任务直接 failed(验证失败路径)
  const IR_DELAY_MS = Number(process.env.MOCK_IR_DELAY_MS || 4000);

  // 全局请求日志:排查「请求到底到没到 mock」一目了然
  if (url.pathname !== '/system_stats') {
    console.log(`[mock] ${method} ${url.pathname}`);
  }

  try {
    // 健康检查
    if (method === 'GET' && url.pathname === '/system_stats') {
      return sendJson(res, 200, { system: { os: 'mock' }, devices: [] });
    }
    // MiniMax Context-IR 提交(后端 MinimaxH3IrService 本地化处理后调用的就是这两个端点)
    if (method === 'POST' && url.pathname === '/v2/h3_context_ir') {
      const body = JSON.parse((await readBody(req)).toString('utf-8') || '{}');
      const taskId = crypto.randomUUID();
      const text = (body.content || []).find((c) => c.type === 'text');
      const images = (body.content || []).filter((c) => c.type === 'image_url');
      irTasks.set(taskId, {
        prompt: text?.text || '',
        fail: process.env.MOCK_IR_FAIL === '1',
        finishAt: Date.now() + IR_DELAY_MS,
      });
      console.log(`[mock] IR 任务 ${taskId} ratio=${body.ratio || '(adaptive)'} dur=${body.duration} imgs=${images.length} prompt=${(text?.text || '').slice(0, 40)}`);
      return sendJson(res, 200, { task_id: taskId });
    }
    // ===== OpenH3-IR sidecar 模拟(openh3 后端,2026-10-28) =====
    // 配合 MINIMAXH3_IR_OPENH3_URL 指向本 mock,无 5090 冒烟 openh3 链路
    // (资产上传去重/brief 编译/能力探测)。MOCK_H3IR_FAIL=1 时 brief 编译返回 500(验证失败路径)。
    if (method === 'PUT' && url.pathname.startsWith('/v1/assets/')) {
      const sha = decodeURIComponent(url.pathname.slice('/v1/assets/'.length));
      const buf = await readBody(req);
      const real = crypto.createHash('sha256').update(buf).digest('hex');
      h3irAssets.set(sha, buf.length);
      console.log(`[mock] h3ir 资产 ${sha.slice(0, 12)}… bytes=${buf.length} sha校验=${real === sha ? '一致' : '不一致(仍收下)'}`);
      return sendJson(res, 200, { ok: true });
    }
    if (method === 'POST' && url.pathname === '/v1/briefs') {
      const body = JSON.parse((await readBody(req)).toString('utf-8') || '{}');
      const intent = (body.intent || '').toString();
      // 字段口径与 h3ir contract v2 对齐(2026-10-28 实测):assets/kind/role/dialogue
      const assets = body.assets || body.attachments || [];
      const roles = assets.map((a) => a.role || 'subject');
      const isFl2v = roles.includes('frame_anchor_first');
      const mode = assets.length === 0 ? 't2va' : isFl2v ? 'fl2va' : 'ref2va';
      const dialogue = body.dialogue || [];
      // 台词按锁定语义回填(后端提取 <d> 后从 intent 剥离,mock 负责还原到产物里,
      // 验证「dialogue 字段逐字保留」链路)
      const dialogueText = dialogue
        .map((d) => `<d>[${d.language}] ${d.text}</d>`)
        .join(' ');
      console.log(`[mock] h3ir brief mode=${mode} seconds=${body.seconds} 附件=${assets.length} dialogue=${dialogue.length} intent=${intent.slice(0, 40)}`);
      if (process.env.MOCK_H3IR_FAIL === '1') {
        return sendJson(res, 500, { error: { type: 'mock_failure', message: 'MOCK_H3IR_FAIL=1 模拟编译失败' } });
      }
      // 按模式拼一份能过后端 validateH3SkillOutput 的合法骨架(原提示词塞进 summary 段);
      // ir 层为对象形态(实测 5090:文档文本在 ir.prompt)
      let prompt;
      if (mode === 'ref2va') {
        prompt = `subject_definitions: <Subject 1> is the character in <Picture 1>.\nsummary: [openh3-mock] ${intent}\nretention_analysis: <Picture 1> face and wardrobe must be preserved.\ndetailed_description: [Shot 1] [openh3-mock] ${intent} ${dialogueText}\noverall_soundscape: ambient sound.\nnon_diegetic_music: N/A`;
      } else if (mode === 'fl2va') {
        prompt = `How the reference pictures align with the target video — Picture 1 (from Shot 1) aligns with the 0.00-second mark of the target video; Picture 2 (from Shot N) aligns with the ${Number(body.seconds) || 10}.00-second mark of the target video.\n\nintegrated_multimodal_description: [Shot 1] [openh3-mock] ${intent} ${dialogueText}\noverall_soundscape: ambient sound.\nnon_diegetic_music: N/A`;
      } else {
        prompt = `integrated_multimodal_description: [Shot 1] [openh3-mock] ${intent} ${dialogueText}\noverall_soundscape: ambient sound.\nnon_diegetic_music: N/A`;
      }
      return sendJson(res, 200, {
        presentation: `[openh3-mock] mode=${mode}`,
        plan: { mode, seconds: body.seconds },
        ir: { ir_version: '1', mode, prompt },
      });
    }
    if (method === 'GET' && (url.pathname === '/v1/capabilities' || url.pathname === '/v1/contract')) {
      return sendJson(res, 200, {
        mock: true,
        endpoint: url.pathname,
        durations: [5.167, 8.0, 10.125, 15.083],
        attachments: { image: 9 },
      });
    }
    // MiniMax Context-IR 轮询(processing → succeeded/failed)
    if (method === 'GET' && url.pathname.startsWith('/v2/query/video_generation/')) {
      const id = decodeURIComponent(url.pathname.slice('/v2/query/video_generation/'.length));
      const t = irTasks.get(id);
      if (!t) return sendJson(res, 404, { error: 'task not found' });
      if (Date.now() < t.finishAt) return sendJson(res, 200, { task: { status: 'processing' } });
      if (t.fail) return sendJson(res, 200, { task: { status: 'failed' } });
      return sendJson(res, 200, { task: { status: 'succeeded', content: { prompt: `[IR优化] ${t.prompt}` } } });
    }
    // 自定义节点探测:MiniMaxH3ContextIR 恒未安装(后端走无 Context-IR 的降级路径,不需要 Key);
    // GetVideoComponents 是 ComfyUI ≥0.3x 核心节点(参考视频拆帧依赖),必须报已安装,
    // 否则带参考视频的 r2v 提交被适配器拒绝(报「缺少核心节点 GetVideoComponents」)
    if (method === 'GET' && url.pathname.startsWith('/object_info')) {
      const cls = decodeURIComponent(url.pathname.slice('/object_info/'.length));
      if (cls === 'GetVideoComponents') {
        return sendJson(res, 200, {
          GetVideoComponents: {
            input: { required: { video: ['VIDEO'] } },
            output: ['IMAGE', 'AUDIO', 'FLOAT', 'INT'],
          },
        });
      }
      return sendJson(res, 404, {});
    }
    // 提交工作流
    if (method === 'POST' && url.pathname === '/prompt') {
      const body = JSON.parse((await readBody(req)).toString('utf-8') || '{}');
      const workflow = body.prompt || body;
      const info = analyzeWorkflow(workflow);
      const now = Date.now();
      const schedule = planSchedule(info.kind, now);
      queueCounter += 1;
      const promptId = crypto.randomUUID();
      const ext = info.kind === 'video' ? 'mp4' : 'png';
      /** @type {Task} */
      const task = {
        prompt_id: promptId,
        number: queueCounter,
        kind: info.kind,
        prompt: info.prompt,
        width: info.width,
        height: info.height,
        refs: info.refs,
        submittedAt: now,
        startAt: schedule.startAt,
        finishAt: schedule.finishAt,
        status: now >= schedule.startAt ? 'running' : 'queued',
        filename: `shotlib/mock_${promptId.slice(0, 8)}_${queueCounter}.${ext}`,
      };
      tasks.set(promptId, task);
      saveTasks();
      console.log(`[mock] 提交 ${info.kind} 任务 ${promptId} #${queueCounter} `
        + `${info.width}x${info.height} 预计 ${(schedule.duration / 1000).toFixed(1)}s `
        + `提示词: ${info.prompt.slice(0, 40)}`);
      return sendJson(res, 200, { prompt_id: promptId, number: queueCounter });
    }
    // 队列状态
    if (method === 'GET' && url.pathname === '/queue') {
      const now = Date.now();
      const running = [];
      const pending = [];
      for (const task of tasks.values()) {
        if (task.status === 'running') running.push([task.number, task.prompt_id, {}]);
        else if (task.status === 'queued' && task.finishAt > now) pending.push([task.number, task.prompt_id, {}]);
      }
      return sendJson(res, 200, { queue_running: running, queue_pending: pending });
    }
    // 删除队列条目(与真实 ComfyUI 一致:POST /queue body {delete:[prompt_id]} 或 {clear:true})
    // 后端「尽力取消/一键清空」靠它召回排队中的任务——缺了它,停止后 mock 队列里的
    // 任务照样滞留执行,与真实服务器行为不一致(dev 测不出远端堆积问题)
    if (method === 'POST' && url.pathname === '/queue') {
      const body = JSON.parse((await readBody(req)).toString('utf-8') || '{}');
      let removedCount = 0;
      if (body.clear) {
        for (const task of tasks.values()) {
          if (task.status === 'queued' || task.status === 'running') {
            task.status = 'error';
            task.error = 'execution_interrupted';
            removedCount++;
          }
        }
      } else if (Array.isArray(body.delete)) {
        for (const id of body.delete) {
          const task = tasks.get(String(id));
          if (task && (task.status === 'queued' || task.status === 'running')) {
            task.status = 'error';
            task.error = 'execution_interrupted';
            removedCount++;
          }
        }
      }
      if (removedCount > 0) saveTasks();
      console.log(`[mock] 队列删除: kind=${body.clear ? 'clear' : 'delete'} 移除=${removedCount}`);
      return sendJson(res, 200, {});
    }
    // 单条 history(未完成返回 404,与真实服务器一致)
    if (method === 'GET' && url.pathname.startsWith('/history/')) {
      const id = decodeURIComponent(url.pathname.slice('/history/'.length));
      const task = tasks.get(id);
      if (!task || (task.status !== 'success' && task.status !== 'error')) {
        return sendJson(res, 404, {});
      }
      return sendJson(res, 200, { [id]: historyEntry(task) });
    }
    // 全部 history
    if (method === 'GET' && url.pathname === '/history') {
      const out = {};
      for (const task of tasks.values()) {
        if (task.status === 'success' || task.status === 'error') {
          out[task.prompt_id] = historyEntry(task);
        }
      }
      return sendJson(res, 200, out);
    }
    // 删除 history(模拟取消并清除痕迹)
    if (method === 'DELETE' && url.pathname.startsWith('/history/')) {
      const id = decodeURIComponent(url.pathname.slice('/history/'.length));
      const task = tasks.get(id);
      if (!task) return sendJson(res, 404, {});
      tasks.delete(id);
      saveTasks();
      console.log(`[mock] 删除任务记录 ${id}`);
      return sendJson(res, 200, {});
    }
    if (method === 'POST' && url.pathname === '/history/delete') {
      const body = JSON.parse((await readBody(req)).toString('utf-8') || '{}');
      for (const id of body.delete || []) tasks.delete(id);
      saveTasks();
      return sendJson(res, 200, {});
    }
    // 中断当前执行任务
    if (method === 'POST' && url.pathname === '/interrupt') {
      const running = [...tasks.values()].find((t) => t.status === 'running');
      if (running) {
        running.status = 'error';
        running.error = 'execution_interrupted';
        running.finishAt = Date.now();
        saveTasks();
        console.log(`[mock] 中断任务 ${running.prompt_id}`);
      }
      return sendJson(res, 200, {});
    }
    // 参考图/参考视频上传:只回显文件名(mock 不消费内容)
    if (method === 'POST' && url.pathname === '/upload/image') {
      const raw = await readBody(req);
      const head = raw.subarray(0, 4096).toString('latin1');
      const match = head.match(/filename="([^"]+)"/);
      const name = match ? match[1] : `mock_upload_${Date.now()}.png`;
      console.log(`[mock] 上传参考附件 ${name} (${raw.length} 字节)`);
      return sendJson(res, 200, { name });
    }
    // 产物下载
    if (method === 'GET' && url.pathname === '/view') {
      return serveView(req, res, url);
    }
    sendJson(res, 404, { error: `未知端点: ${method} ${url.pathname}` });
  } catch (err) {
    console.error('[mock] 请求处理失败:', err);
    sendJson(res, 500, { error: err.message });
  }
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`[mock] 模拟 ComfyUI 测试厂商已启动: http://127.0.0.1:${PORT}`);
  console.log(`[mock] 图片延迟 ${IMAGE_DELAY_MS}ms,视频延迟 ${VIDEO_DELAY_MS}ms,视频帧数 ${VIDEO_FRAMES}`);
  console.log(`[mock] 数据目录: ${DATA_DIR}`);
  console.log(`[mock] 后端配置: COMFYUI_BASE_URL=http://127.0.0.1:${PORT}`);
});
