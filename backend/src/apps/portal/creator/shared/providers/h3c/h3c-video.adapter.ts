import { Injectable } from '@nestjs/common';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import * as crypto from 'crypto';
import { spawn, ChildProcess } from 'child_process';
import { BaseAdapter } from '@/shared/ai/domain/adapters/base.adapter';
import { UnifiedModelRequest } from '@/shared/ai/domain/types/unified-request.type';
import { UnifiedModelResponse } from '@/shared/ai/domain/types/unified-response.type';
import { AdapterConfig } from '@/shared/ai/domain/types/model-adapter.type';
import {
  HealthStatus,
  ModelCapability,
  PollingMode,
  TaskStatus,
} from '@/shared/ai/domain/types/task-status.enum';
import { ModelException } from '@/shared/ai/domain/exceptions/model.exception';
import { H3CErrorParser } from './h3c-error.parser';
import { resolveH3CSize } from './h3c-size';
import { fetchAssetBuffer } from '@/shared/upload/asset-fetch.util';

/** 单个变体的调参(来自 model.json,厂商层自识别) */
interface H3CVariantTuning {
  steps: number;
  reuse: number;
  layers: number;
  hd: boolean;
}

/** 本地任务记录(进程句柄 + 产物路径 + 诊断缓冲) */
interface H3CTaskRecord {
  taskId: string;
  modelId: string;
  proc: ChildProcess;
  outputPath: string;
  stdoutTail: string;
  stderrTail: string;
  exitCode: number | null;
  startedAt: number;
  finishedAt: number | null;
  tempDir: string;
  /** 最近一次已记录的进度键(phase/completed/total),变化时才打日志,避免刷屏 */
  lastProgressKey?: string;
}

/** stderr/stdout 保留尾部长度(字节),失败诊断用 */
const TAIL_BYTES = 8000;

/**
 * H3C 本地推理视频适配器(h3.c 命令行 MiniMax-H3 / Apple Metal)
 *
 * 与其它 HTTP 厂商的本质差异:h3.c 是本地阻塞命令,单视频几分钟~几十分钟。
 * 故走「异步子进程」模型:
 *   - submit:下载参考图 → spawn 子进程 → 立即返回 taskId(PENDING)
 *   - query:轮询子进程退出码 + 输出文件是否存在
 *   - cancel:kill 子进程
 * 产物落盘到平台静态目录 uploads/h3c/,返回相对 URL 由前端经静态服务访问;
 * 参考图经 fetchAssetBuffer 下载(本站 URL 读本地磁盘,外网 URL 走 SSRF 防护)。
 *
 * 路径配置(环境变量,均带本机默认值兜底):
 *   H3C_BINARY_PATH  h3 二进制(默认 /Volumes/Python/h3.c/h3)
 *   H3C_MODEL_DIR    模型目录(默认 /Volumes/Python/h3.c/MiniMax-H3)
 */
@Injectable()
export class H3CVideoAdapter extends BaseAdapter {
  readonly config: AdapterConfig = {
    modelId: 'h3c-video',
    modelName: 'H3C 本地视频',
    modelType: 'video',
    capabilities: [ModelCapability.VIDEO_GENERATION, ModelCapability.ASYNC_TASK],
    isAsync: true,
    pollingMode: PollingMode.CLIENT_SIDE,
    enabled: true,
  };

  private binaryPath = '';
  private modelDir = '';
  /** h3 二进制所在目录,作为子进程工作目录(h3.c 从 cwd 加载 h3_shaders.metal 等资源) */
  private workDir = '';
  private variantTuning = new Map<string, H3CVariantTuning>();
  private tasks = new Map<string, H3CTaskRecord>();

  protected createErrorParser(): H3CErrorParser {
    return new H3CErrorParser();
  }

  protected async doInitialize(): Promise<void> {
    // 路径配置:env 优先,本机默认值兜底(与 CLAUDE.md 厂商隔离:路径收敛在厂商层)
    this.binaryPath = path.resolve(
      (process.env.H3C_BINARY_PATH || '').trim() || '/Volumes/Python/h3.c/h3',
    );
    this.modelDir = path.resolve(
      (process.env.H3C_MODEL_DIR || '').trim() ||
        '/Volumes/Python/h3.c/MiniMax-H3',
    );
    // h3.c 从工作目录(cwd)加载 h3_shaders.metal 等资源,必须以二进制所在目录为工作目录
    // (等价于手动 `cd /Volumes/Python/h3.c && ./h3`);否则报
    // 「cannot compile h3_shaders.metal: The file could't be opened」
    this.workDir = path.dirname(this.binaryPath);

    // 读取 model.json 变体(复用 minimaxi 的多候选路径探测,dist/src 均覆盖)
    const modelJsonPath = this.locateModelJson();
    if (modelJsonPath) {
      const modelConfig = JSON.parse(fs.readFileSync(modelJsonPath, 'utf-8'));
      const variants = (modelConfig.variants || []).filter(
        (v: any) => v.type === 'video',
      );
      this.config.variants = variants;
      for (const v of variants) {
        const steps = Number(v.steps) > 0 ? Number(v.steps) : 20;
        const reuse = Number(v.reuse) > 0 ? Number(v.reuse) : 2;
        const layers = Number(v.layers) > 0 ? Number(v.layers) : 45;
        this.variantTuning.set(v.id, {
          steps,
          reuse,
          layers,
          hd: v.id.endsWith('-hd'),
        });
      }
      this.logger.log(
        `[H3CVideoAdapter] 加载 model.json: ${modelJsonPath}, 变体=${variants.map((v: any) => v.id).join(',')}`,
      );
    } else {
      this.logger.warn('[H3CVideoAdapter] 未找到 model.json,无变体可用');
    }

    const binOk = fs.existsSync(this.binaryPath);
    const modelOk = fs.existsSync(this.modelDir);
    if (!binOk || !modelOk) {
      this.config.enabled = false;
      this.logger.warn(
        `[H3CVideoAdapter] 环境不可用: binary=${this.binaryPath}(存在=${binOk}) modelDir=${this.modelDir}(存在=${modelOk})`,
      );
    } else {
      this.logger.log(
        `[H3CVideoAdapter] 就绪: binary=${this.binaryPath} modelDir=${this.modelDir}`,
      );
    }
  }

  async healthCheck(): Promise<HealthStatus> {
    if (!this.config.enabled) return HealthStatus.UNHEALTHY;
    if (!fs.existsSync(this.binaryPath) || !fs.existsSync(this.modelDir)) {
      return HealthStatus.UNHEALTHY;
    }
    return HealthStatus.HEALTHY;
  }

  async process(request: UnifiedModelRequest): Promise<UnifiedModelResponse> {
    // 视频异步任务,process 直接委托 submit
    return this.submit!(request);
  }

  async submit(request: UnifiedModelRequest): Promise<UnifiedModelResponse> {
    const startTime = Date.now();
    const modelId = request.modelId;
    const tuning = this.variantTuning.get(modelId);
    if (!tuning) {
      throw new ModelException(
        `H3C 变体未配置调参: ${modelId}`,
        'H3C_NO_VARIANT',
        400,
        false,
      );
    }
    if (!fs.existsSync(this.binaryPath) || !fs.existsSync(this.modelDir)) {
      throw new ModelException(
        'H3C 本地推理环境不可用(二进制或模型目录缺失),请检查 H3C_BINARY_PATH / H3C_MODEL_DIR',
        'H3C_ENV_MISSING',
        503,
        false,
      );
    }

    // 回收已完成但未被 query 清理的旧记录(前端放弃轮询时不泄漏内存/tempDir)
    this.pruneFinished();

    // 并发控制:本机 GPU 密集,同刻只允许一个任务(concurrent_limit=1 的程序化兜底)
    const running = this.countRunning();
    if (running > 0) {
      throw new ModelException(
        'H3C 本地推理繁忙,已有任务在生成中,请稍后重试',
        'H3C_BUSY',
        503,
        true,
      );
    }

    // 参考生视频必须有文本提示词(动作/镜头描述),空提示词 h3 单次模式无意义
    const prompt = (request.input.text || request.parameters?.prompt || '').trim();
    if (!prompt) {
      throw new ModelException(
        'H3C 参考生视频需要文本提示词(动作/镜头描述)',
        'H3C_NO_PROMPT',
        400,
        false,
      );
    }

    const taskId = `h3c_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
    const tempDir = path.join(os.tmpdir(), `h3c-${taskId}`);
    fs.mkdirSync(tempDir, { recursive: true });

    try {
      // 1. 下载参考图/参考视频到本地临时文件(h3 只接受本地路径)
      const refImageArgs: string[] = [];
      const refImages = (request.input.referenceImageUrls || []).slice(0, 9);
      for (let i = 0; i < refImages.length; i++) {
        const localPath = await this.downloadToFile(
          refImages[i],
          path.join(tempDir, `ref-${i}.png`),
        );
        refImageArgs.push('--ref-image', localPath);
      }
      const refVideoArgs: string[] = [];
      const refVideos = (request.input.referenceVideoUrls || []).slice(0, 3);
      for (let i = 0; i < refVideos.length; i++) {
        const localPath = await this.downloadToFile(
          refVideos[i],
          path.join(tempDir, `refvideo-${i}.mp4`),
        );
        refVideoArgs.push('--ref-video', localPath);
      }

      // 2. 输出目录(平台静态服务 uploads/h3c/)
      const outputDir = path.join(process.cwd(), 'uploads', 'h3c');
      fs.mkdirSync(outputDir, { recursive: true });
      const outputPath = path.join(outputDir, `${taskId}.mp4`);

      // 3. 构建命令行参数(含输出路径)
      const args = this.buildArgs(request, tuning, outputPath, refImageArgs, refVideoArgs);

      this.logger.log(
        `[H3CVideoAdapter] submit model=${modelId} taskId=${taskId} refImages=${refImages.length} refVideos=${refVideos.length} args=${args.join(' ').slice(0, 400)}`,
      );

      // 4. spawn 子进程(异步,不阻塞 submit 返回)
      const proc = spawn(this.binaryPath, args, {
        cwd: this.workDir,
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: false,
      });

      const record: H3CTaskRecord = {
        taskId,
        modelId,
        proc,
        outputPath,
        stdoutTail: '',
        stderrTail: '',
        exitCode: null,
        startedAt: Date.now(),
        finishedAt: null,
        tempDir,
      };
      this.tasks.set(taskId, record);

      proc.stdout?.on('data', (d: Buffer) => {
        record.stdoutTail = (record.stdoutTail + d.toString()).slice(-TAIL_BYTES);
      });
      proc.stderr?.on('data', (d: Buffer) => {
        record.stderrTail = (record.stderrTail + d.toString()).slice(-TAIL_BYTES);
        // 实时进度日志:h3.c 阶段进度(如 denoise 12/20)变化时打一条,
        // 排障时 tail 后端日志即可看到真实去噪步数,不再干等退出
        const prog = this.parseProgress(record.stderrTail);
        if (prog) {
          const key = `${prog.phase}/${prog.completed}/${prog.total}`;
          if (key !== record.lastProgressKey) {
            record.lastProgressKey = key;
            this.logger.log(
              `[H3CVideoAdapter] 进度 taskId=${taskId} ${prog.phase} ${prog.completed}/${prog.total}`,
            );
          }
        }
      });
      proc.on('error', (err: Error) => {
        record.stderrTail = (
          record.stderrTail + `\n[spawn error] ${err.message}`
        ).slice(-TAIL_BYTES);
        record.exitCode = -1;
        record.finishedAt = Date.now();
      });
      proc.on('close', (code: number | null) => {
        record.exitCode = code;
        record.finishedAt = Date.now();
        this.logger.log(
          `[H3CVideoAdapter] 进程退出 taskId=${taskId} code=${code} elapsed=${Math.round((record.finishedAt - record.startedAt) / 1000)}s`,
        );
      });

      return this.buildSuccessResponse(
        { taskId, status: TaskStatus.PENDING },
        {
          modelId,
          processingTime: Date.now() - startTime,
          rawResponse: { taskId, outputPath },
        },
      );
    } catch (error: any) {
      // 下载失败/参数错误:清理临时目录后抛出
      this.cleanupTempDir(tempDir);
      if (error instanceof ModelException) throw error;
      throw new ModelException(
        `H3C 提交失败: ${error?.message || '未知错误'}`,
        'H3C_SUBMIT_ERROR',
        500,
        true,
      );
    }
  }

  async query(taskId: string, modelId?: string): Promise<UnifiedModelResponse> {
    const startTime = Date.now();
    const actualModelId = modelId || '';
    const record = this.tasks.get(taskId);

    // 服务重启后内存任务表丢失:退化为「按输出文件是否存在」判断
    if (!record) {
      const outputPath = this.outputPathFor(taskId);
      if (fs.existsSync(outputPath)) {
        this.logger.warn(
          `[H3CVideoAdapter] 任务记录丢失但产物存在,判为完成 taskId=${taskId}`,
        );
        return this.buildSuccessResponse(
          {
            taskId,
            status: TaskStatus.COMPLETED,
            urls: [this.publicUrl(taskId)],
          },
          { modelId: actualModelId, processingTime: Date.now() - startTime },
        );
      }
      return this.buildSuccessResponse(
        {
          taskId,
          status: TaskStatus.FAILED,
          extra: { error: '任务记录不存在(服务可能已重启)且无产物' },
        },
        { modelId: actualModelId, processingTime: Date.now() - startTime },
      );
    }

    // 进程仍在运行
    if (record.finishedAt === null) {
      const elapsed = Math.round((Date.now() - record.startedAt) / 1000);
      // 透传真实进度:从 stderr 尾部解析 h3.c 最新阶段(如 denoise 12/20),
      // 前端轮询可显示「去噪 12/20」而非干等(进度在 extra.progress)
      const prog = this.parseProgress(record.stderrTail || record.stdoutTail);
      return this.buildSuccessResponse(
        {
          taskId,
          status: TaskStatus.RUNNING,
          progress: undefined,
          extra: {
            elapsedSeconds: elapsed,
            ...(prog
              ? {
                  progress: {
                    phase: prog.phase,
                    completed: prog.completed,
                    total: prog.total,
                  },
                }
              : {}),
          },
        },
        { modelId: actualModelId, processingTime: Date.now() - startTime },
      );
    }

    // 进程已退出:清理临时目录(参考图) + 从内存任务表移除(避免长跑任务泄漏);
    // 局部 record 引用仍可继续读取 exitCode/outputPath/stderrTail
    this.cleanupTempDir(record.tempDir);
    this.tasks.delete(taskId);

    if (record.exitCode === 0 && fs.existsSync(record.outputPath)) {
      const elapsed = Math.round((record.finishedAt - record.startedAt) / 1000);
      this.logger.log(
        `[H3CVideoAdapter] 完成 taskId=${taskId} elapsed=${elapsed}s output=${record.outputPath}`,
      );
      return this.buildSuccessResponse(
        {
          taskId,
          status: TaskStatus.COMPLETED,
          urls: [this.publicUrl(taskId)],
          extra: { elapsedSeconds: elapsed },
        },
        { modelId: actualModelId, processingTime: Date.now() - startTime },
      );
    }

    // 失败:透传 stderr 尾部作为真实根因(强日志/结构化错误)
    const errText = (record.stderrTail || record.stdoutTail || '').trim();
    this.logger.error(
      `[H3CVideoAdapter] 失败 taskId=${taskId} exitCode=${record.exitCode} stderr=${errText.slice(-600)}`,
    );
    return this.buildSuccessResponse(
      {
        taskId,
        status: TaskStatus.FAILED,
        extra: { error: errText || `进程退出码 ${record.exitCode}` },
      },
      { modelId: actualModelId, processingTime: Date.now() - startTime },
    );
  }

  async cancel(taskId: string): Promise<boolean> {
    const record = this.tasks.get(taskId);
    if (!record) return false;
    if (record.finishedAt !== null) return false;
    try {
      record.proc.kill('SIGTERM');
      this.cleanupTempDir(record.tempDir);
      this.logger.log(`[H3CVideoAdapter] 已取消 taskId=${taskId}`);
      return true;
    } catch (error: any) {
      this.logger.warn(
        `[H3CVideoAdapter] 取消失败 taskId=${taskId}: ${error?.message}`,
      );
      return false;
    }
  }

  /**
   * 业务参数 → h3.c 命令行参数(不含模型目录/输出路径,由 submit 组装)
   */
  transformRequest(request: UnifiedModelRequest): any {
    const modelId = request.modelId;
    const tuning = this.variantTuning.get(modelId) || {
      steps: 20,
      reuse: 2,
      layers: 45,
      hd: false,
    };
    const params = request.parameters || {};
    // 前端统一产出 [图N]/[图片N]/[视频N] 方括号标记,提交前转换为 h3.c Ref2VA 的
    // <Picture N>/<Video N> 引用标签(顺序须与 --ref-image/--ref-video 连接顺序一致)
    const prompt = this.convertReferenceMarks(
      (request.input.text || params.prompt || '').trim(),
    );
    const ratio = (params.ratio as string) || '16:9';
    // hd 变体固定短边 768 原生画布;标准/快速变体按前端 resolution(480p/768p)
    const resolution = tuning.hd
      ? '768p'
      : ((params.resolution as string) || '480p');
    const size = resolveH3CSize(ratio, resolution);
    const duration = this.clampDuration(Number(params.duration), tuning.hd);
    // seed 缺省/空串/非法 → 随机;否则取整使用(空串 Number('')===0 会静默锁 0,需显式排除)
    const seedRaw = (params.seed ?? '').toString().trim();
    const seedNum = Number(seedRaw);
    const seed =
      seedRaw !== '' && Number.isFinite(seedNum)
        ? Math.floor(seedNum)
        : Math.floor(Math.random() * 2 ** 31);

    return {
      prompt,
      width: size.width,
      height: size.height,
      seconds: duration,
      steps: tuning.steps,
      reuse: tuning.reuse,
      layers: tuning.layers,
      seed,
      resolution,
      ratio,
    };
  }

  transformResponse(
    rawResponse: any,
    metadata?: { modelId: string; processingTime: number },
  ): UnifiedModelResponse {
    return this.buildSuccessResponse(
      rawResponse?.data || rawResponse || {},
      {
        modelId: metadata?.modelId || this.config.modelId,
        processingTime: metadata?.processingTime || 0,
      },
    );
  }

  // ---- 私有工具 ----

  /** 构建 h3.c 命令行参数(单次模式,含输出路径) */
  private buildArgs(
    request: UnifiedModelRequest,
    tuning: H3CVariantTuning,
    outputPath: string,
    refImageArgs: string[],
    refVideoArgs: string[],
  ): string[] {
    const t = this.transformRequest(request);
    const args: string[] = [
      '-d', this.modelDir,
      '-p', t.prompt,
      '--width', String(t.width),
      '--height', String(t.height),
      '--seconds', String(t.seconds),
      '--steps', String(tuning.steps),
      '--reuse', String(tuning.reuse),
      '--layers', String(tuning.layers),
      '--seed', String(t.seed),
      // 回退 SDPA transpose 兼容路径,规避 864×480 级分辨率下 MPS attention 矩阵超限崩溃
      // (h3.c README 实测:864×480 不加此开关 2~3 秒即崩,属 MPS 内核硬限制而非内存不足)
      '--use-slower-row-major-attention-output',
      '-o', outputPath,
    ];
    return [...args, ...refImageArgs, ...refVideoArgs];
  }

  /**
   * 参考标记转换:前端方括号标记 → h3.c Ref2VA 尖括号标签。
   * [图N]/[图片N] → <Picture N>(参考图),[视频N] → <Video N>(参考视频),
   * 编号与 --ref-image/--ref-video 追加顺序一一对应。
   */
  private convertReferenceMarks(prompt: string): string {
    return prompt
      .replace(/\[视频(\d+)\]/g, '<Video $1>')
      .replace(/\[图片?(\d+)\]/g, '<Picture $1>');
  }

  /**
   * 从 stderr/stdout 尾部解析 h3.c 最新进度。
   * h3.c 进度经 cli_progress 输出到 stderr,格式 "\r%-25s %4d/%-4d"(阶段名在前,
   * 如 "denoise 12/20"),同阶段用 \r 覆盖更新、切阶段时 \n 换行;阶段名如
   * tokenizer / text encoder / Qwen vision / video VAE load。
   * 部分查看器把 \r 折叠后视觉顺序会变成数字在前(如 "18/27 Qwen vision"),
   * 故双向兼容「阶段名在前」与「数字在前」两种排列,取最后出现的最新进度。
   */
  private parseProgress(
    tail: string,
  ): { phase: string; completed: number; total: number } | null {
    if (!tail) return null;
    // 阶段名只含字母与空格(不含数字,避免贪婪吞到下一步的数字)
    const phaseWord = '[a-zA-Z][a-zA-Z ]*';
    const patterns: Array<{
      re: RegExp;
      phase: number;
      completed: number;
      total: number;
    }> = [
      // 阶段名在前: "phase completed/total"(h3.c 真实 stderr 顺序)
      {
        re: new RegExp(`(${phaseWord})\\s+(\\d+)\\s*/\\s*(\\d+)`, 'g'),
        phase: 1,
        completed: 2,
        total: 3,
      },
      // 数字在前: "completed/total phase"(部分查看器折叠 \r 后的视觉顺序)
      {
        re: new RegExp(`(\\d+)\\s*/\\s*(\\d+)\\s+(${phaseWord})`, 'g'),
        phase: 3,
        completed: 1,
        total: 2,
      },
    ];
    let best: { index: number; phase: string; completed: number; total: number } | null =
      null;
    for (const p of patterns) {
      let m: RegExpExecArray | null;
      while ((m = p.re.exec(tail)) !== null) {
        const completed = Number(m[p.completed]);
        const total = Number(m[p.total]);
        if (total > 0 && Number.isFinite(completed) && Number.isFinite(total)) {
          const phase = m[p.phase].trim();
          if (!best || m.index > best.index) {
            best = { index: m.index, phase, completed, total };
          }
        }
      }
    }
    return best ? { phase: best.phase, completed: best.completed, total: best.total } : null;
  }

  /** 下载 URL 到本地文件,返回本地路径(本站 uploads 读磁盘,外网走 SSRF 防护) */
  private async downloadToFile(url: string, destPath: string): Promise<string> {
    const ownBaseUrl = (process.env.UPLOAD_BASE_URL || '').trim();
    const buffer = await fetchAssetBuffer(url, ownBaseUrl, {
      timeoutMs: 60000,
      maxSizeBytes: 50 * 1024 * 1024,
    });
    fs.writeFileSync(destPath, buffer);
    return destPath;
  }

  private outputPathFor(taskId: string): string {
    return path.join(process.cwd(), 'uploads', 'h3c', `${taskId}.mp4`);
  }

  private publicUrl(taskId: string): string {
    return `/uploads/h3c/${taskId}.mp4`;
  }

  /**
   * 时长钳制:h3.c MPS attention 上限决定大分辨率只能出短片段。
   * 短边 480(864×480)实测 2~3 秒稳定、4 秒崩;短边 768(1344×768)更紧,限 2 秒。
   * 长时长需降分辨率 + --token-reduction(r2v 首版不做,故直接钳短)。
   */
  private clampDuration(raw: number, hd: boolean): number {
    const d = Math.round(raw);
    const max = hd ? 2 : 3;
    if (!Number.isFinite(d) || d <= 0) return 2;
    return Math.min(max, Math.max(1, d));
  }

  private countRunning(): number {
    let n = 0;
    for (const r of this.tasks.values()) {
      if (r.finishedAt === null) n++;
    }
    return n;
  }

  /** 清理已完成但未被 query 回收的进程记录(避免前端放弃轮询后内存/tempDir 泄漏) */
  private pruneFinished(): void {
    for (const [id, r] of this.tasks) {
      if (r.finishedAt !== null) {
        this.cleanupTempDir(r.tempDir);
        this.tasks.delete(id);
      }
    }
  }

  private cleanupTempDir(dir: string): void {
    try {
      if (dir && fs.existsSync(dir)) {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    } catch {
      // 清理失败不影响主流程
    }
  }

  /** 定位 model.json(编译产物优先,src 源码兜底) */
  private locateModelJson(): string | null {
    const candidates = [
      path.resolve(__dirname, 'model.json'),
      path.resolve(
        process.cwd(), 'dist', 'src', 'apps', 'portal', 'creator',
        'shared', 'providers', 'h3c', 'model.json',
      ),
      path.resolve(
        process.cwd(), 'src', 'apps', 'portal', 'creator',
        'shared', 'providers', 'h3c', 'model.json',
      ),
    ];
    for (const p of candidates) {
      if (fs.existsSync(p)) return p;
    }
    return null;
  }
}
