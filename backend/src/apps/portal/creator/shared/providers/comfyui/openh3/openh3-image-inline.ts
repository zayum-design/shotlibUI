/**
 * openh3 direct 参考图「平台侧下载 + 压缩 + base64 内联」(2026-11-20)
 *
 * 背景(2026-11-19 生产实录,dev 环境 IR 优化 502):
 *   direct 写作把参考图 URL 原样发给 sidecar → vLLM 自己去远程抓图,三个硬伤:
 *   ① vLLM 抓图默认超时只有 5s(VLLM_IMAGE_FETCH_TIMEOUT),平台侧 5MB 级大图实测
 *      要 6.0s/4.5s → aiohttp TimeoutError → str(e) 恰好是空串 → vLLM 抛
 *      HTTPException(500, detail="") → sidecar 转 502 → 平台看到「未归类的 IR 错误」,
 *      白等 3 次重试(每次最长 10 分钟)。
 *   ② 托管 ComfyUI 实例(算家云等)被回收后,平台侧 ComfyUI 产物 URL 变死链
 *      (ECONNREFUSED),vLLM 主机同样连不上 → 整条 IR 必然失败(实测第 3 张参考图)。
 *   ③ 上下文预算被参考图吃干:2048×2048 的 PNG 按 Qwen2.5-VL 口径是
 *      (2048/28)² ≈ 5329 视觉 token/张,6 张就 3 万多 token(实测 prompt 44.2k 中
 *      视觉占大头),离 61440 上限只余 ~7.8k,模板再涨就 400。
 *
 * 本模块把「谁去抓图」从 vLLM 换回平台,并在平台侧把图压到「够识别内容」:
 *   - 平台下载一次字节 → 压缩(长边 ≤1280,JPEG q3)→ 以 data URL(base64)进消息;
 *   - vLLM 不再有网络 I/O:抓图超时这条根因消失,也不再受 vLLM 主机网络限制;
 *   - 压缩后单张 ~200~400KB(原 5MB),视觉 token 降到 ~1/3(2048² → 1280²),
 *     请求体与上下文预算同时缓解;
 *   - 死链在平台侧就能判定并分流:永久失效(拒连/404)不再重试下载,瞬时抖动重试 2 次;
 *     最终仍失败的图按既有语义「跳过 + 重编号 <Picture N>」(与 openh3 briefs 路径、
 *     comfyui 视频适配器取料失败完全同款),不因一张图废掉整条 IR。
 *
 * 压缩只作用于「IR 写作模型读参考图」这一环;真正出片的 ComfyUI 仍用原图全分辨率,
 * 不影响成片画质。
 *
 * 口径说明:
 *   - 压缩走 ffmpeg(@ffmpeg-installer/ffmpeg,仓库既有依赖,与 asset-io.service 同源);
 *     ffmpeg 不可用或失败时**降级用原字节**(不阻断 IR),并打日志。
 *   - 同一批图在进程内按 URL 缓存(压缩后字节,上限封顶),片段重试/多片段同图不重复下载。
 *   - 视觉 token 估算按压缩后的尺寸(Qwen2.5-VL:patch 14 + 2×2 合并 = 每 token 28×28 像素),
 *     用于提示词预算保护,不是精确值(服务器侧 mm_processor 可能另有 max_pixels 限制)。
 */

import { spawn } from 'child_process';
import ffmpegInstaller from '@ffmpeg-installer/ffmpeg';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

/** 内联后的单张参考图 */
export interface OpenH3InlineImagePayload {
  /** 原始 URL(日志与错误定位用) */
  url: string;
  /**
   * data:<mime>;base64,<...>,直接进 OpenAI 兼容多模态消息
   *
   * 惰性求值:不内联(只做可达性校验)的场景不会白造一份 base64 字符串;
   * 同一 payload 实例内只算一次。
   */
  readonly dataUrl: string;
  mime: string;
  /** 送进消息的字节数(压缩后) */
  bytes: number;
  /** base64 后的字符数(不构造字符串即可估算请求体膨胀) */
  base64Length: number;
  width: number;
  height: number;
  /** 估算视觉 token(Qwen2.5-VL 口径,按压缩后尺寸) */
  visionTokens: number;
  /** true=命中进程内缓存(本次未重复下载/压缩) */
  cached: boolean;
}

/**
 * 参考图不可达(平台侧下载失败)
 *
 * permanent=true 表示「地址已永久失效」(连接被拒/域名解析失败/404/410):
 * 重试无意义,必须让用户重新生成该图;permanent=false 表示瞬时抖动(超时/5xx/连接重置)。
 */
export class OpenH3ReferenceImageUnavailableError extends Error {
  constructor(
    /** 1 起下标(与 <Picture N> 一致) */
    public readonly index: number,
    public readonly url: string,
    public readonly reason: string,
    public readonly permanent: boolean,
    /** 该图在提示词里的绑定说明(帮用户定位该重生成哪一张) */
    public readonly note?: string,
  ) {
    super(
      `openh3 参考图不可达: 第${index}张 <Picture ${index}> ${reason}` +
        `${note ? ` | 绑定说明:${String(note).slice(0, 80)}` : ''}` +
        ` | ${String(url).slice(0, 160)}`,
    );
    this.name = 'OpenH3ReferenceImageUnavailableError';
  }
}

/** 单张图的下载结果(成功或失败) */
export interface OpenH3ImageFetchOutcome {
  index: number;
  payload?: OpenH3InlineImagePayload;
  error?: OpenH3ReferenceImageUnavailableError;
}

/**
 * 单张参考图的**轻量可达性探测**结果(HEAD,不下正文)
 *
 * 2026-11-20 stable 实测:参考图是 2048² PNG(4~6MB),而本机到自有存储的公网隧道
 * 只有 ~310KB/s → 单张 5.8MB 要 18.4s;并发下载会把带宽摊薄 → 大图必然超时。
 * 所以「平台侧下载正文」不能作为 IR 的必经之路:
 * - 默认只做 HEAD 探测(单张 0.2~0.6s,8 张并发 0.34s)→ 识别**确认已死**的地址;
 * - 正文下载仅在显式开启内联时进行,且**失败绝不丢图**(见服务层)。
 */
export interface OpenH3ImageProbe {
  /** 1 起下标(与 <Picture N> 一致) */
  index: number;
  url: string;
  /** false = 确认已死(404/410/403/连接被拒/域名解析失败) */
  alive: boolean;
  /** true = 确认永久失效(重试无意义);false = 暂时不确定(超时/5xx) */
  permanent: boolean;
  /** content-length(字节);HEAD 未给则 undefined */
  bytes?: number;
  /** 判定依据(日志用) */
  reason?: string;
}

/** 内联选项 */
export interface InlineOpenH3ImagesOptions {
  /** 单张下载超时(默认 30s;平台侧到 OSS/ComfyUI 的往返) */
  timeoutMs?: number;
  /** 并发下载数(默认 3;再多会挤占带宽,大图并行反而更慢) */
  concurrency?: number;
  /** 每张图的绑定说明(错误消息里带出来) */
  notes?: Array<string | undefined>;
  /** 瞬时失败的额外重试次数(默认 2,即最多尝试 3 次) */
  transientRetries?: number;
  /** 关掉进程内缓存(单测用) */
  useCache?: boolean;
  /** 压缩后长边上限(默认 1280;<=0 关闭压缩) */
  maxDimension?: number;
  /** JPEG 质量(ffmpeg -q:v,1~31,越小越好;默认 3) */
  jpegQuality?: number;
}

// ===== 下载并发闸门 + 跨请求去重(2026-11-20) =====

/**
 * 进程内全局下载并发上限
 *
 * 2026-11-20 stable 实测:本机到自有存储的公网隧道是**总带宽限速**(单连接 496KB/s、
 * 8 路并行也只有 625KB/s)。批量 IR 优化时若每个片段各自并发下 7 张图,会把链路打满
 * → 全部超时 → 图退回 URL → vLLM 侧抓图超时(5s 默认)→ 500 空 message。
 * 故设全局闸门:同一时刻全进程最多 N 个下载,其余排队。
 */
const GLOBAL_DOWNLOAD_MAX = 4;
let globalDownloadActive = 0;
const globalDownloadWaiters: Array<() => void> = [];

async function acquireGlobalDownloadSlot(): Promise<void> {
  if (globalDownloadActive < GLOBAL_DOWNLOAD_MAX) {
    globalDownloadActive++;
    return;
  }
  await new Promise<void>((resolve) => {
    globalDownloadWaiters.push(() => {
      globalDownloadActive++;
      resolve();
    });
  });
}

function releaseGlobalDownloadSlot(): void {
  globalDownloadActive = Math.max(0, globalDownloadActive - 1);
  const next = globalDownloadWaiters.shift();
  if (next) next();
}

/**
 * 同一 URL 的在途下载去重
 *
 * 一批片段共享同一批角色/场景图(同一 URL)→ 并发 IR 时不该重复下载同一张图
 * (既浪费带宽又互相抢带宽)。这里让后来的调用等同一个 Promise。
 */
const inflightDownloads = new Map<string, Promise<InlineCacheEntry>>();

// ===== 压缩参数(2026-11-20) =====

/** 压缩后长边上限:VL 只需「能识别内容」,1280 已足够(2048² → 1280² 视觉 token 降到 ~1/3) */
const DEFAULT_MAX_DIMENSION = 1280;
/** JPEG 质量(ffmpeg -q:v):3 ≈ 高质量、体积小 */
const DEFAULT_JPEG_QUALITY = 3;
/** 超过这个体积就压缩(即便尺寸不大,PNG 也可能几 MB) */
const COMPRESS_BYTES_THRESHOLD = 512 * 1024;

// ===== 进程内缓存(按 URL 缓存压缩后的字节,体积上限封顶) =====

interface InlineCacheEntry {
  buffer: Buffer;
  mime: string;
  width: number;
  height: number;
  bytes: number;
  at: number;
}

/** 缓存原始字节上限(32MB) */
const INLINE_CACHE_MAX_BYTES = 32 * 1024 * 1024;
/** 缓存有效期(30 分钟):托管 ComfyUI 实例回收后旧字节没有意义,但短期重复用很省 */
const INLINE_CACHE_TTL_MS = 30 * 60 * 1000;

const inlineCache = new Map<string, InlineCacheEntry>();
let inlineCacheBytes = 0;

function cacheGet(url: string): InlineCacheEntry | null {
  const hit = inlineCache.get(url);
  if (!hit) return null;
  if (Date.now() - hit.at > INLINE_CACHE_TTL_MS) {
    inlineCacheBytes -= hit.buffer.byteLength;
    inlineCache.delete(url);
    return null;
  }
  // LRU:命中后移到队尾
  inlineCache.delete(url);
  inlineCache.set(url, hit);
  return hit;
}

function cachePut(url: string, entry: InlineCacheEntry): void {
  const old = inlineCache.get(url);
  if (old) {
    inlineCacheBytes -= old.buffer.byteLength;
    inlineCache.delete(url);
  }
  inlineCache.set(url, entry);
  inlineCacheBytes += entry.buffer.byteLength;
  while (inlineCacheBytes > INLINE_CACHE_MAX_BYTES && inlineCache.size > 1) {
    const oldestKey = inlineCache.keys().next().value as string | undefined;
    if (!oldestKey) break;
    const oldest = inlineCache.get(oldestKey);
    if (oldest) inlineCacheBytes -= oldest.buffer.byteLength;
    inlineCache.delete(oldestKey);
  }
}

/** 清空内联缓存(单测用) */
export function resetOpenH3InlineCache(): void {
  inlineCache.clear();
  inlineCacheBytes = 0;
}

// ===== token 估算 =====

/** CJK 及全角标点(按 1 token/字估);其余按 3.5 字符/token 估(英文为主) */
const CJK_PATTERN = /[⺀-鿿豈-﫿︰-﹏＀-￯]/g;

/** 文本 token 粗估(中文 ~1 字/token,英文 ~3.5 字符/token) */
export function estimateTextTokens(text: string): number {
  if (!text) return 0;
  const cjk = (text.match(CJK_PATTERN) || []).length;
  const rest = text.length - cjk;
  return Math.ceil(cjk * 1.05 + rest / 3.5);
}

/** 视觉 token 估算(Qwen2.5-VL:patch 14 + 2×2 合并 → 每 token 覆盖 28×28 像素) */
export function estimateVisionTokens(width: number, height: number): number {
  if (!width || !height) return 0;
  return Math.ceil(width / 28) * Math.ceil(height / 28);
}

// ===== 图片尺寸解析(不引第三方库,直接读文件头) =====

export interface ImageDimensions {
  width: number;
  height: number;
}

function readJpegDimensions(buf: Buffer): ImageDimensions | null {
  let pos = 2;
  while (pos + 9 < buf.length) {
    if (buf[pos] !== 0xff) {
      pos++;
      continue;
    }
    const marker = buf[pos + 1];
    // 填充字节与无载荷标记
    if (marker === 0xff || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      pos += 2;
      continue;
    }
    // 到达图像数据 / 结束标记:后面没有尺寸信息
    if (marker === 0xda || marker === 0xd9) return null;
    const segLen = buf.readUInt16BE(pos + 2);
    const isSof =
      marker >= 0xc0 &&
      marker <= 0xcf &&
      marker !== 0xc4 && // DHT
      marker !== 0xc8 && // JPG
      marker !== 0xcc; // DAC
    if (isSof) {
      return {
        height: buf.readUInt16BE(pos + 5),
        width: buf.readUInt16BE(pos + 7),
      };
    }
    pos += 2 + segLen;
  }
  return null;
}

function readWebpDimensions(buf: Buffer): ImageDimensions | null {
  const chunk = buf.slice(12, 16).toString('latin1');
  if (chunk === 'VP8 ') {
    const idx = buf.indexOf(Buffer.from([0x9d, 0x01, 0x2a]), 20);
    if (idx < 0) return null;
    return {
      width: buf.readUInt16LE(idx + 3) & 0x3fff,
      height: buf.readUInt16LE(idx + 5) & 0x3fff,
    };
  }
  if (chunk === 'VP8L') {
    const bits = buf.readUInt32LE(21);
    return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
  }
  if (chunk === 'VP8X') {
    const width = buf[24] | (buf[25] << 8) | (buf[26] << 16);
    const height = buf[27] | (buf[28] << 8) | (buf[29] << 16);
    return { width: width + 1, height: height + 1 };
  }
  return null;
}

/** 从字节读图片尺寸(PNG/JPEG/WebP/GIF/BMP);读不出返回 null */
export function readImageDimensions(buf: Buffer): ImageDimensions | null {
  if (!buf || buf.length < 16) return null;
  // PNG:IHDR 固定在 8..24
  if (
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47
  ) {
    return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
  }
  // GIF:LSFD little-endian 宽高
  if (buf.slice(0, 3).toString('latin1') === 'GIF') {
    return { width: buf.readUInt16LE(6), height: buf.readUInt16LE(8) };
  }
  // BMP:宽高在 18/22(高度可能为负,取绝对值)
  if (buf[0] === 0x42 && buf[1] === 0x4d) {
    return {
      width: Math.abs(buf.readInt32LE(18)),
      height: Math.abs(buf.readInt32LE(22)),
    };
  }
  if (
    buf.slice(0, 4).toString('latin1') === 'RIFF' &&
    buf.slice(8, 12).toString('latin1') === 'WEBP'
  ) {
    return readWebpDimensions(buf);
  }
  if (buf[0] === 0xff && buf[1] === 0xd8) {
    return readJpegDimensions(buf);
  }
  return null;
}

/** 按字节猜 MIME(Content-Type 缺失/不可信时兜底) */
export function guessImageMime(buf: Buffer): string {
  if (buf.length >= 8 && buf.readUInt32BE(0) === 0x89504e47) return 'image/png';
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return 'image/jpeg';
  }
  if (buf.length >= 3 && buf.slice(0, 3).toString('latin1') === 'GIF') {
    return 'image/gif';
  }
  if (
    buf.length >= 12 &&
    buf.slice(0, 4).toString('latin1') === 'RIFF' &&
    buf.slice(8, 12).toString('latin1') === 'WEBP'
  ) {
    return 'image/webp';
  }
  if (buf.length >= 2 && buf[0] === 0x42 && buf[1] === 0x4d) return 'image/bmp';
  return 'image/png';
}

// ===== 压缩(ffmpeg) =====

/**
 * ffmpeg 可执行文件路径(仓库既有依赖;取不到则禁用压缩)
 *
 * 用**静态 import**而不是运行期 require:运行期 require 在部分环境(如 jest 的模块
 * 注册表)会偶发返回 undefined → 表现为「部分图压了、部分没压」的随机行为。
 * 静态 import 一次解析、结果确定;再校验文件真实存在,不存在就明确禁用压缩。
 */
let ffmpegPathCache: string | null | undefined;

function getFfmpegPath(): string | null {
  if (ffmpegPathCache !== undefined) return ffmpegPathCache;
  const p = (ffmpegInstaller as any)?.path;
  const ok = typeof p === 'string' && !!p && fs.existsSync(p);
  ffmpegPathCache = ok ? p : null;
  if (!ffmpegPathCache) {
    console.error(
      `[IR压缩] 找不到 ffmpeg 可执行文件(${p || '未解析到路径'}),参考图不压缩(体积/视觉 token 维持原样)`,
    );
  }
  return ffmpegPathCache;
}

/**
 * 压缩图片(长边 ≤ maxDimension,输出 JPEG)
 *
 * 只在「确实过大」时调用(尺寸超限或体积超阈值);失败一律降级返回 null,
 * 由调用方用原字节继续(不阻断 IR)。
 */
export async function compressImageForVl(
  buffer: Buffer,
  mime: string,
  opts: { maxDimension?: number; jpegQuality?: number } = {},
): Promise<{ buffer: Buffer; mime: string; width: number; height: number } | null> {
  const maxDimension = opts.maxDimension ?? DEFAULT_MAX_DIMENSION;
  if (maxDimension <= 0) return null;
  const dims = readImageDimensions(buffer);
  const tooBig =
    !!dims &&
    (Math.max(dims.width, dims.height) > maxDimension ||
      buffer.byteLength > COMPRESS_BYTES_THRESHOLD);
  if (!tooBig) return null;
  const ffmpegPath = getFfmpegPath();
  if (!ffmpegPath) return null;
  try {
    const ext = mime === 'image/jpeg' ? 'jpg' : mime === 'image/webp' ? 'webp' : 'png';
    const out = await runFfmpegJpeg(
      buffer,
      ffmpegPath,
      maxDimension,
      opts.jpegQuality ?? DEFAULT_JPEG_QUALITY,
      ext,
    );
    if (!out || !out.length) return null;
    const outDims = readImageDimensions(out);
    if (!outDims) return null;
    return { buffer: out, mime: 'image/jpeg', width: outDims.width, height: outDims.height };
  } catch (e: any) {
    // 压缩失败不阻断 IR(降级用原字节),但必须留下原因——否则线上只表现为
    // 「请求体没变小」而查不到根因(2026-11-20 曾因 ffmpeg 管道不吃 PNG 而全体失效)
    console.error(
      `[IR压缩] ffmpeg 失败,降级用原字节: ${e?.message || e}`,
    );
    return null;
  }
}

/**
 * 跑一次 ffmpeg:PNG/JPEG 输入 → 缩放 → JPEG 输出
 *
 * 用**临时文件**而不是管道:ffmpeg 的 PNG 解码器不吃非可寻址输入
 * (2026-11-20 实测:`-i pipe:0` 时 PNG 全部压不动,只有 JPEG 能压;
 * 改回文件输入后 5.77MB PNG → 101KB JPEG 正常)。
 */
function runFfmpegJpeg(
  input: Buffer,
  ffmpegPath: string,
  maxDimension: number,
  quality: number,
  ext: string,
): Promise<Buffer> {
  const tmpDir = path.join(os.tmpdir(), 'ir-inline-ffmpeg');
  fs.mkdirSync(tmpDir, { recursive: true });
  const stamp = `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  const src = path.join(tmpDir, `in-${stamp}.${ext}`);
  const dst = path.join(tmpDir, `out-${stamp}.jpg`);
  return new Promise<Buffer>((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      for (const f of [src, dst]) {
        try {
          if (fs.existsSync(f)) fs.unlinkSync(f);
        } catch {
          /* 清理失败不影响主流程 */
        }
      }
    };
    try {
      fs.writeFileSync(src, input);
    } catch (e) {
      reject(e);
      return;
    }
    const proc = spawn(
      ffmpegPath,
      [
        '-hide_banner',
        '-loglevel',
        'error',
        '-i',
        src,
        '-vf',
        `scale=${maxDimension}:${maxDimension}:force_original_aspect_ratio=decrease`,
        '-q:v',
        String(Math.min(31, Math.max(1, quality))),
        '-y',
        dst,
      ],
      { stdio: ['ignore', 'ignore', 'pipe'] },
    );
    let stderr = '';
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      proc.kill('SIGKILL');
      cleanup();
      reject(new Error('ffmpeg 压缩超时'));
    }, 60_000);
    proc.stderr.on('data', (c: Buffer) => {
      stderr += c.toString('utf-8').slice(0, 200);
    });
    proc.on('error', (e) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      cleanup();
      reject(e);
    });
    proc.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        if (code === 0 && fs.existsSync(dst)) {
          resolve(fs.readFileSync(dst));
        } else {
          reject(new Error(`ffmpeg 退出码 ${code}: ${stderr.slice(0, 120)}`));
        }
      } catch (e) {
        reject(e);
      } finally {
        cleanup();
      }
    });
  });
}

// ===== 可达性探测(HEAD) =====

/**
 * HEAD 探测一批参考图的可达性(不下正文)
 *
 * 只把「确认已死」的地址判为 dead:404/410/403/连接被拒/域名解析失败。
 * 超时、5xx、连接重置一律算 alive(地址可能只是慢/拥塞)——**宁可多送一张图给
 * vLLM 也不要丢图**:丢图会让 IR 产物把多个角色绑到同一张参考图上(实测三个角色
 * 全绑 <Picture 1>),比慢几十秒严重得多。
 */
export async function probeOpenH3Images(
  urls: string[],
  opts: { timeoutMs?: number; concurrency?: number } = {},
): Promise<OpenH3ImageProbe[]> {
  const timeoutMs = opts.timeoutMs ?? 15_000;
  const concurrency = Math.max(1, Math.min(opts.concurrency ?? 4, 8));
  const probes: OpenH3ImageProbe[] = new Array(urls.length);
  let cursor = 0;
  const worker = async (): Promise<void> => {
    for (;;) {
      const i = cursor++;
      if (i >= urls.length) return;
      probes[i] = await probeOne(urls[i], i + 1, timeoutMs);
    }
  };
  await Promise.all(
    Array.from(
      { length: Math.min(concurrency, Math.max(urls.length, 1)) },
      () => worker(),
    ),
  );
  return probes;
}

async function probeOne(
  url: string,
  index: number,
  timeoutMs: number,
): Promise<OpenH3ImageProbe> {
  if (url.startsWith('data:')) {
    return { index, url, alive: true, permanent: false };
  }
  try {
    const resp = await fetch(url, {
      method: 'HEAD',
      signal: AbortSignal.timeout(timeoutMs),
    });
    const lenHeader = resp.headers?.get?.('content-length');
    const bytes = lenHeader ? Number(lenHeader) : undefined;
    // 404/410 文件没了;403 鉴权失效(托管网关换实例后常见)——都是永久死链
    if (resp.status === 404 || resp.status === 410 || resp.status === 403) {
      return {
        index,
        url,
        alive: false,
        permanent: true,
        bytes: Number.isFinite(bytes) ? bytes : undefined,
        reason: `HTTP ${resp.status}(文件已不存在或鉴权失效)`,
      };
    }
    // 405 = 该源站不支持 HEAD(不代表图没了);2xx/3xx 其它码都按"可达"处理
    return {
      index,
      url,
      alive: true,
      permanent: false,
      bytes: Number.isFinite(bytes) ? bytes : undefined,
      reason: resp.ok ? undefined : `HTTP ${resp.status}`,
    };
  } catch (e) {
    const { permanent, reason } = classifyFetchFailure(e, timeoutMs);
    return {
      index,
      url,
      // 永久失效(拒连/解析失败)才判死;超时/5xx 一律按"活着但慢"处理
      alive: !permanent,
      permanent,
      reason,
    };
  }
}

// ===== 下载 + 内联 =====

/** 失败分类:永久失效(拒连/解析失败/404/410/403)vs 瞬时抖动(超时/5xx/连接重置) */
function classifyFetchFailure(e: any, timeoutMs: number): {
  permanent: boolean;
  reason: string;
} {
  const status = e?.status;
  if (typeof status === 'number') {
    if (status === 404 || status === 410) {
      return { permanent: true, reason: `HTTP ${status}(文件已不存在)` };
    }
    if (status === 401 || status === 403) {
      return { permanent: true, reason: `HTTP ${status}(鉴权失败,地址可能已失效)` };
    }
    return { permanent: false, reason: `HTTP ${status}` };
  }
  const code: string | undefined = e?.cause?.code || e?.code;
  const name: string | undefined = e?.cause?.name || e?.name;
  if (
    name === 'TimeoutError' ||
    code === 'ETIMEDOUT' ||
    code === 'UND_ERR_HEADERS_TIMEOUT' ||
    code === 'UND_ERR_BODY_TIMEOUT'
  ) {
    return { permanent: false, reason: `下载超时(${timeoutMs}ms)` };
  }
  if (
    code === 'ECONNREFUSED' ||
    code === 'ENOTFOUND' ||
    code === 'EAI_AGAIN' ||
    code === 'EHOSTUNREACH' ||
    code === 'ENETUNREACH'
  ) {
    return { permanent: true, reason: `连接失败(${code},目标主机不可达)` };
  }
  if (code === 'ECONNRESET' || code === 'EPIPE') {
    return { permanent: false, reason: `连接中断(${code})` };
  }
  return {
    permanent: false,
    reason: `${name || 'Error'}: ${e?.message || '未知错误'}`,
  };
}

async function downloadImageBytes(
  url: string,
  timeoutMs: number,
): Promise<{ buf: Buffer; mime: string }> {
  const resp = await fetch(url, {
    headers: { Accept: 'image/*,*/*' },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!resp.ok) {
    const err: any = new Error(`HTTP ${resp.status}`);
    err.status = resp.status;
    throw err;
  }
  const buf = Buffer.from(await resp.arrayBuffer());
  if (!buf.length) {
    const err: any = new Error('空响应体');
    err.status = 'empty';
    throw err;
  }
  const headerMime = (resp.headers.get('content-type') || '').split(';')[0].trim();
  const mime =
    headerMime && headerMime.startsWith('image/')
      ? headerMime
      : guessImageMime(buf);
  return { buf, mime };
}

/** base64 后的字符数(不构造字符串) */
function base64LengthOf(bytes: number): number {
  return Math.ceil(bytes / 3) * 4;
}

/** 用缓存条目构造 payload(dataUrl 惰性求值) */
function buildPayload(
  url: string,
  entry: InlineCacheEntry,
  cached: boolean,
): OpenH3InlineImagePayload {
  let memo: string | undefined;
  const { mime, width, height, bytes } = entry;
  return {
    url,
    mime,
    bytes,
    base64Length: base64LengthOf(bytes),
    width,
    height,
    visionTokens: estimateVisionTokens(width, height),
    cached,
    get dataUrl(): string {
      if (memo === undefined) {
        memo = `data:${mime};base64,${entry.buffer.toString('base64')}`;
      }
      return memo;
    },
  };
}

/** 已内联的 data URL 直接放行(不重复下载) */
function parseDataUrl(url: string): OpenH3InlineImagePayload | null {
  const m = url.match(/^data:([a-zA-Z0-9/+.-]+);base64,(.+)$/s);
  if (!m) return null;
  const [, mime, b64] = m;
  const bytes = Math.floor((b64.length * 3) / 4);
  let memo: string | undefined;
  return {
    url,
    mime,
    bytes,
    base64Length: b64.length,
    width: 0,
    height: 0,
    visionTokens: 0,
    cached: true,
    get dataUrl(): string {
      if (memo === undefined) memo = url;
      return memo;
    },
  };
}

async function inlineOne(
  url: string,
  index: number,
  opts: InlineOpenH3ImagesOptions,
): Promise<OpenH3InlineImagePayload> {
  const timeoutMs = opts.timeoutMs ?? 30_000;
  const note = opts.notes?.[index - 1];
  const inline = parseDataUrl(url);
  if (inline) return inline;
  if (opts.useCache !== false) {
    const hit = cacheGet(url);
    if (hit) return buildPayload(url, hit, true);
  }
  // 同一 URL 的在途下载共享(批量片段并发 IR 时不重复下载同一张图)
  let pending = inflightDownloads.get(url);
  if (!pending) {
    pending = downloadAndCache(url, timeoutMs, opts).finally(() => {
      inflightDownloads.delete(url);
    });
    inflightDownloads.set(url, pending);
  }
  try {
    const entry = await pending;
    return buildPayload(url, entry, false);
  } catch (e) {
    if (e instanceof OpenH3ReferenceImageUnavailableError) {
      // 补上本次调用方的图序号与绑定说明(共享下载时首个调用方的信息会丢)
      throw new OpenH3ReferenceImageUnavailableError(
        index,
        url,
        e.reason,
        e.permanent,
        note ?? e.note,
      );
    }
    throw e;
  }
}

/** 下载 + 压缩 + 入缓存(带全局并发闸门与瞬时重试) */
async function downloadAndCache(
  url: string,
  timeoutMs: number,
  opts: InlineOpenH3ImagesOptions,
): Promise<InlineCacheEntry> {
  const retries = Math.max(0, opts.transientRetries ?? 1);
  let lastPermanent = false;
  let lastReason = '未知错误';
  for (let attempt = 0; attempt <= retries; attempt++) {
    await acquireGlobalDownloadSlot();
    try {
      const { buf, mime } = await downloadImageBytes(url, timeoutMs);
      // 压缩到「够识别内容」的尺寸(VL 侧视觉 token 与请求体同时受益);
      // 压缩失败降级用原字节(不阻断 IR)
      const compressed = await compressImageForVl(buf, mime, {
        maxDimension: opts.maxDimension,
        jpegQuality: opts.jpegQuality,
      });
      const entry: InlineCacheEntry = compressed
        ? {
            buffer: compressed.buffer,
            mime: compressed.mime,
            width: compressed.width,
            height: compressed.height,
            bytes: compressed.buffer.byteLength,
            at: Date.now(),
          }
        : (() => {
            const dims = readImageDimensions(buf) || { width: 0, height: 0 };
            return {
              buffer: buf,
              mime,
              width: dims.width,
              height: dims.height,
              bytes: buf.byteLength,
              at: Date.now(),
            };
          })();
      if (opts.useCache !== false) cachePut(url, entry);
      return entry;
    } catch (e) {
      const { permanent, reason } = classifyFetchFailure(e, timeoutMs);
      lastPermanent = permanent;
      lastReason = reason;
      if (permanent) break;
      if (attempt < retries) {
        await new Promise((r) => setTimeout(r, 500 * (attempt + 1)));
      }
    } finally {
      releaseGlobalDownloadSlot();
    }
  }
  throw new OpenH3ReferenceImageUnavailableError(
    0,
    url,
    lastReason,
    lastPermanent,
  );
}

/**
 * 逐张下载参考图并内联为 data URL(失败不抛,按张返回成败)
 *
 * 返回结果与入参同序;失败项的 error 里带 1 起下标(与 <Picture N> 对齐)、
 * 失败原因与「永久/瞬时」判定,由调用方决定跳过还是重编号。
 */
export async function fetchAndInlineOpenH3Images(
  urls: string[],
  opts: InlineOpenH3ImagesOptions = {},
): Promise<OpenH3ImageFetchOutcome[]> {
  const concurrency = Math.max(1, Math.min(opts.concurrency ?? 3, 8));
  const outcomes: OpenH3ImageFetchOutcome[] = new Array(urls.length);
  let cursor = 0;
  const worker = async (): Promise<void> => {
    for (;;) {
      const i = cursor++;
      if (i >= urls.length) return;
      try {
        outcomes[i] = {
          index: i + 1,
          payload: await inlineOne(urls[i], i + 1, opts),
        };
      } catch (e) {
        outcomes[i] = {
          index: i + 1,
          error:
            e instanceof OpenH3ReferenceImageUnavailableError
              ? e
              : new OpenH3ReferenceImageUnavailableError(
                  i + 1,
                  urls[i],
                  (e as Error)?.message || '未知错误',
                  false,
                  opts.notes?.[i],
                ),
        };
      }
    }
  };
  const workers = Array.from(
    { length: Math.min(concurrency, Math.max(urls.length, 1)) },
    () => worker(),
  );
  await Promise.all(workers);
  return outcomes;
}

/**
 * 一次性取全部参考图(全部成功才返回);任一张失败即抛
 * (调用方需要「全有或全无」时使用;direct 路径用上面的逐张版本以便跳过坏图)
 */
export async function inlineOpenH3ReferenceImages(
  urls: string[],
  opts: InlineOpenH3ImagesOptions = {},
): Promise<OpenH3InlineImagePayload[]> {
  const outcomes = await fetchAndInlineOpenH3Images(urls, opts);
  const payloads: OpenH3InlineImagePayload[] = [];
  for (const o of outcomes) {
    if (o.error) throw o.error;
    payloads.push(o.payload!);
  }
  return payloads;
}

// ===== 请求预算估算 =====

/** direct 一次写作请求的上下文预算估算 */
export interface OpenH3RequestBudget {
  systemTokens: number;
  userTokens: number;
  visionTokens: number;
  totalTokens: number;
}

/**
 * 估算一次 direct 写作请求占用的上下文 token
 *
 * system/user 为纯文本(按中英混排粗估);视觉 token 由图片像素按 Qwen2.5-VL 口径估算
 * (用压缩后的尺寸,即 VL 实际看到的分辨率)。
 * 粗估用途:预算保护(超限提前失败/压缩输出预算)与日志观测,不追求精确。
 */
export function estimateOpenH3RequestBudget(opts: {
  system: string;
  userParts: unknown[];
  images: Array<Pick<OpenH3InlineImagePayload, 'visionTokens'>>;
}): OpenH3RequestBudget {
  const systemTokens = estimateTextTokens(opts.system);
  let userTokens = 0;
  for (const part of opts.userParts) {
    const p = part as { type?: string; text?: string };
    if (p && p.type === 'text' && typeof p.text === 'string') {
      userTokens += estimateTextTokens(p.text);
    }
  }
  const visionTokens = opts.images.reduce(
    (sum, im) => sum + (im.visionTokens || 0),
    0,
  );
  return {
    systemTokens,
    userTokens,
    visionTokens,
    totalTokens: systemTokens + userTokens + visionTokens,
  };
}
