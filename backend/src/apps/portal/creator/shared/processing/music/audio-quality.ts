/**
 * 音乐产物质量自检：识别「恒定白噪声」结果
 *
 * 为什么需要：
 * 服务器端音乐模型部署异常时(权重无效/文本编码器与 DiT 版本不匹配/节点为占位实现)，
 * 采样会产出**与输入完全无关的恒定白噪声**——听感就是"1 秒杂音"，
 * 但 HTTP 200、文件时长也对，肉眼/接口层面完全看不出问题。
 * 这里在入库前用客观统计量把它拦下来，让用户立刻看到真实原因。
 *
 * 判据(实测标定)：
 * - 恒定白噪声：RMS 包络变异系数 CV≈0.004、零交叉率 ZCR≈0.144、谱平坦度≈0.001
 * - 正常音乐  ：CV≈0.5+、ZCR≈0.03、谱平坦度≈0.02
 * ⇒ 阈值取 CV<0.02 且 ZCR>0.08（与正常音乐相差一个数量级，误判风险极低）。
 */
import { Logger } from '@nestjs/common';
import { execFile } from 'child_process';
import { promisify } from 'util';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const execFileAsync = promisify(execFile);
const logger = new Logger('AudioQuality');

/** 包络变异系数上限（低于此值视为能量恒定） */
const ENVELOPE_CV_MAX = 0.02;
/** 零交叉率下限（高于此值视为噪声状） */
const ZCR_MIN = 0.08;

/**
 * 音频质量致命错误（白噪声等）：与「转存失败可回退原地址」不同，
 * 这类结果**不可用**，必须让整条任务失败并把原因暴露给用户，
 * 不能静默回退成"生成成功"。
 */
export class AudioQualityError extends Error {
  readonly code = 'AUDIO_QUALITY_REJECTED';
  constructor(message: string) {
    super(message);
    this.name = 'AudioQualityError';
  }
}

export interface AudioQualityReport {
  /** 是否疑似恒定白噪声（整段） */
  suspectedWhiteNoise: boolean;
  /** RMS 包络变异系数 */
  envelopeCv: number;
  /** 零交叉率 */
  zcr: number;
  /** 检测时长（秒） */
  durationSec: number;
  /**
   * 尾部无效音频起点（秒）
   *
   * ACE-Step 的音频码由 LLM 规划，长度可能短于请求时长：
   * 剩余部分要么被静音补齐、要么退化成无结构噪声（听感"忙音"）。
   * 这里逐秒找"从某秒起持续无音乐结构"的起点，供调用方裁剪。
   */
  noiseTailStartSec?: number;
  /**
   * 是否疑似「单一乐器/长延音贯穿全曲」
   *
   * 判据：相邻秒的**主导频率**几乎不变（半音级以内）且**谱峰集中度高**
   * → 说明有一件乐器的延音从头到尾拖着（用户听感"一直有件乐器在响且刺耳"）。
   */
  sustainedTone?: boolean;
  /** 主导频率的中位偏差（相对值，越小越像同一音持续） */
  dominantFreqDrift?: number;
  /** 逐秒明细（秒 → {rms, flatness}），便于排障 */
  seconds?: Array<{ sec: number; rms: number; flatness: number }>;
  /** 跳过原因（ffmpeg 不可用/解码失败等） */
  skipped?: string;
}

/**
 * 检测音频是否为恒定白噪声
 * @param filePath 音频文件本地路径
 */
export async function detectWhiteNoise(
  filePath: string,
): Promise<AudioQualityReport> {
  const empty: AudioQualityReport = {
    suspectedWhiteNoise: false,
    envelopeCv: 0,
    zcr: 0,
    durationSec: 0,
  };
  let ffmpegPath: string;
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const ffmpegInstaller = require('@ffmpeg-installer/ffmpeg');
    ffmpegPath = ffmpegInstaller.path;
    if (!ffmpegPath || !fs.existsSync(ffmpegPath)) {
      return { ...empty, skipped: 'ffmpeg 不可用,跳过噪声自检' };
    }
  } catch {
    return { ...empty, skipped: 'ffmpeg 依赖缺失,跳过噪声自检' };
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'audio-qc-'));
  const wavPath = path.join(tmpDir, 'probe.wav');
  try {
    await execFileAsync(
      ffmpegPath,
      ['-y', '-v', 'error', '-i', filePath, '-ac', '1', '-ar', '8000', wavPath],
      { timeout: 120000 },
    );
    const samples = readMonoWav(wavPath);
    if (!samples || samples.length < 8000) {
      return { ...empty, skipped: '音频过短或解码为空,跳过噪声自检' };
    }
    const sampleRate = 8000;
    const durationSec = samples.length / sampleRate;

    // RMS 包络（0.25s 窗）
    const win = Math.max(1, Math.floor(sampleRate * 0.25));
    const envs: number[] = [];
    for (let i = 0; i + win <= samples.length; i += win) {
      let sum = 0;
      for (let j = 0; j < win; j++) sum += samples[i + j] * samples[i + j];
      envs.push(Math.sqrt(sum / win));
    }
    const mean = envs.reduce((a, b) => a + b, 0) / (envs.length || 1);
    const variance =
      envs.reduce((a, b) => a + (b - mean) * (b - mean), 0) /
      (envs.length || 1);
    const envelopeCv = mean > 1e-6 ? Math.sqrt(variance) / mean : 1;

    // 零交叉率
    let crossings = 0;
    for (let i = 1; i < samples.length; i++) {
      if ((samples[i - 1] < 0 && samples[i] >= 0) || (samples[i - 1] >= 0 && samples[i] < 0)) {
        crossings++;
      }
    }
    const zcr = crossings / (samples.length - 1);

    const suspectedWhiteNoise = envelopeCv < ENVELOPE_CV_MAX && zcr > ZCR_MIN;

    // 逐秒分析：找"尾部无音乐结构"的起点
    const seconds: Array<{ sec: number; rms: number; flatness: number }> = [];
    const dominantFreqs: number[] = [];
    const peakRatios: number[] = [];
    for (let sec = 0; sec < Math.floor(samples.length / sampleRate); sec++) {
      const seg = samples.subarray(sec * sampleRate, (sec + 1) * sampleRate);
      if (seg.length < sampleRate / 2) break;
      let sum = 0;
      for (let i = 0; i < seg.length; i++) sum += seg[i] * seg[i];
      const rms = Math.sqrt(sum / seg.length);
      const spec = fftMagnitude(seg);
      let total = 0;
      for (let i = 0; i < spec.length; i++) total += spec[i];
      let geo = 0;
      let arith = 0;
      for (let i = 0; i < spec.length; i++) {
        const p = (spec[i] * spec[i]) / (total * total || 1);
        geo += Math.log(p + 1e-12);
        arith += p;
      }
      const flatness =
        arith > 0 ? Math.exp(geo / spec.length) / (arith / spec.length) : 0;
      // 主导频率 + 谱峰集中度（用于识别"一器到底/长延音贯穿"）
      let peakIdx = 0;
      for (let i = 1; i < spec.length; i++) if (spec[i] > spec[peakIdx]) peakIdx = i;
      const dominantFreq = (peakIdx * sampleRate) / seg.length;
      const peakRatio = total > 0 ? spec[peakIdx] / total : 0;
      seconds.push({ sec, rms, flatness });
      dominantFreqs.push(dominantFreq);
      peakRatios.push(peakRatio);
    }
    const noiseTailStartSec = findNoiseTailStart(seconds);

    // 「一器到底 / 长延音贯穿」判定：主导频率在有效段内几乎不变 + 谱峰集中
    let sustainedTone = false;
    let dominantFreqDrift: number | undefined;
    if (dominantFreqs.length >= 8) {
      const sortedFreqs = [...dominantFreqs].sort((a, b) => a - b);
      const median = sortedFreqs[Math.floor(sortedFreqs.length / 2)] || 0;
      const drift =
        median > 0
          ? dominantFreqs.reduce((a, f) => a + Math.abs(f - median), 0) /
            dominantFreqs.length /
            median
          : 1;
      dominantFreqDrift = drift;
      const avgPeakRatio =
        peakRatios.reduce((a, b) => a + b, 0) / (peakRatios.length || 1);
      // 主导频率漂移 < 2%（约四分之一音）且谱峰有一定集中度 → 同一件乐器的音持续贯穿
      // （峰占比阈值放宽：富泛音乐器的基频虽稳，能量却分散在多个泛音上）
      sustainedTone = drift < 0.02 && avgPeakRatio > 0.008;
    }

    logger.log(
      `[音频自检] cv=${envelopeCv.toFixed(4)} zcr=${zcr.toFixed(3)} 时长=${durationSec.toFixed(1)}s → ${
        suspectedWhiteNoise
          ? '疑似恒定白噪声'
          : noiseTailStartSec !== undefined
            ? `正常(尾部 ${noiseTailStartSec}s 起无结构)`
            : sustainedTone
              ? `正常(疑似单一乐器/长延音贯穿,主导频率漂移=${(dominantFreqDrift ?? 0).toFixed(4)})`
              : '正常'
      }`,
    );
    return {
      suspectedWhiteNoise,
      envelopeCv,
      zcr,
      durationSec,
      noiseTailStartSec,
      sustainedTone,
      dominantFreqDrift,
      seconds,
    };
  } catch (e: any) {
    return { ...empty, skipped: `音频解码失败:${e?.message || e}` };
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
}

/**
 * 找"尾部无音乐结构"的起点（秒）
 *
 * 判据：从某秒起**连续**若干秒的谱平坦度明显高于正常音乐段、且能量不呈音乐式起伏
 * → 视为 LLM 音频码规划不足后的无结构段（听感"忙音"）。
 * 正常音乐段的谱平坦度通常 < 0.05；无结构噪声段显著更高。
 */
function findNoiseTailStart(
  seconds: Array<{ sec: number; rms: number; flatness: number }>,
): number | undefined {
  if (seconds.length < 6) return undefined;
  // 用前 1/3 作为"正常段"基线（取谱平坦度中位数）
  const head = seconds.slice(0, Math.max(3, Math.floor(seconds.length / 3)));
  const sorted = head.map((x) => x.flatness).sort((a, b) => a - b);
  const baseline = sorted[Math.floor(sorted.length / 2)] || 0;
  const threshold = Math.max(0.08, baseline * 6);
  // 几乎无声的段（LLM 音频码不足后由静音补齐）
  const SILENCE_RMS = 0.008;

  const invalid = (x: { rms: number; flatness: number }): boolean =>
    x.flatness > threshold || x.rms < SILENCE_RMS;

  // 找**最后一段有效内容**的位置：其后的连续无效段即尾部无效区
  let lastValid = -1;
  for (let i = 0; i < seconds.length; i++) {
    if (!invalid(seconds[i])) lastValid = i;
  }
  const tailStart = lastValid + 1;
  const tailLen = seconds.length - tailStart;
  // 尾部无效段至少 4 秒才值得裁（更短的多是正常留白）
  if (tailLen < 4) return undefined;
  // 整段都无效 → 交给"恒定白噪声"判定处理，不在此裁
  if (lastValid < 0) return undefined;
  return seconds[tailStart]?.sec;
}

/** 原地 FFT（基 2，迭代版）——求一段信号的幅度谱 */
function fftMagnitude(samples: Float32Array): Float64Array {
  const n = samples.length;
  const re = new Float64Array(n);
  const im = new Float64Array(n);
  for (let i = 0; i < n; i++) re[i] = samples[i];
  // 位反转
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      const t = re[i]; re[i] = re[j]; re[j] = t;
      const ti = im[i]; im[i] = im[j]; im[j] = ti;
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (-2 * Math.PI) / len;
    const wRe = Math.cos(ang);
    const wIm = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let curRe = 1;
      let curIm = 0;
      const half = len >> 1;
      for (let k = 0; k < half; k++) {
        const uRe = re[i + k];
        const uIm = im[i + k];
        const vRe = re[i + k + half] * curRe - im[i + k + half] * curIm;
        const vIm = re[i + k + half] * curIm + im[i + k + half] * curRe;
        re[i + k] = uRe + vRe;
        im[i + k] = uIm + vIm;
        re[i + k + half] = uRe - vRe;
        im[i + k + half] = uIm - vIm;
        const nextRe = curRe * wRe - curIm * wIm;
        curIm = curRe * wIm + curIm * wRe;
        curRe = nextRe;
      }
    }
  }
  const out = new Float64Array(n / 2);
  for (let i = 0; i < n / 2; i++) {
    out[i] = Math.sqrt(re[i] * re[i] + im[i] * im[i]);
  }
  return out;
}

/**
 * 裁掉音频尾部的无效段（LLM 音频码规划不足后的无结构噪声/静音）
 * @param srcPath 源文件
 * @param keepSeconds 保留时长（秒）
 * @param outPath 输出文件
 * @returns 是否裁剪成功
 */
export async function trimAudioTail(
  srcPath: string,
  keepSeconds: number,
  outPath: string,
): Promise<boolean> {
  if (!(keepSeconds > 0)) return false;
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const ffmpegInstaller = require('@ffmpeg-installer/ffmpeg');
    const ffmpegPath = ffmpegInstaller.path;
    if (!ffmpegPath || !fs.existsSync(ffmpegPath)) return false;
    await execFileAsync(
      ffmpegPath,
      [
        '-y', '-v', 'error',
        '-i', srcPath,
        '-t', String(keepSeconds),
        '-c:a', 'libmp3lame', '-q:a', '4',
        outPath,
      ],
      { timeout: 180000 },
    );
    return fs.existsSync(outPath) && fs.statSync(outPath).size > 0;
  } catch (e: any) {
    logger.warn(`[音频自检] 裁剪尾部失败: ${e?.message || e}`);
    return false;
  }
}

/**
 * 响度归一化（EBU R128 → -14 LUFS，峰值 -1.0dBTP）
 *
 * 为什么需要：ACE-Step 的输出电平很不稳定（实测同一台机器上从 -17dB 到 -55dB 都有）。
 * 电平过低时人耳会把底噪放大成"刺耳的沙沙声"，听感极差；影视配乐必须落在
 * 可听的响度区间。用 ffmpeg loudnorm 单遍动态归一化，输出电平统一且不削顶（目标对齐官方 loud ≈ -14.5dB）。
 *
 * @param filePath 输入文件
 * @param outPath 输出文件（与输入同目录的 .norm.<ext>）
 * @returns 是否归一化成功
 */
export async function normalizeAudioLoudness(
  filePath: string,
  outPath: string,
): Promise<boolean> {
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const ffmpegInstaller = require('@ffmpeg-installer/ffmpeg');
    const ffmpegPath = ffmpegInstaller.path;
    if (!ffmpegPath || !fs.existsSync(ffmpegPath)) return false;
    await execFileAsync(
      ffmpegPath,
      [
        '-y', '-v', 'error',
        '-i', filePath,
        '-af', 'loudnorm=I=-14:TP=-1.0:LRA=11',
        outPath,
      ],
      { timeout: 240000 },
    );
    return fs.existsSync(outPath) && fs.statSync(outPath).size > 0;
  } catch (e: any) {
    logger.warn(`[音频自检] 响度归一化失败: ${e?.message || e}`);
    return false;
  }
}

/** 读 16bit PCM 单声道 wav → Float32Array(-1..1) */
function readMonoWav(filePath: string): Float32Array | null {
  const buf = fs.readFileSync(filePath);
  if (buf.length < 44) return null;
  // 简易 RIFF 解析：找 'data' 块
  let offset = 12;
  let dataStart = -1;
  let dataSize = 0;
  while (offset + 8 <= buf.length) {
    const id = buf.toString('ascii', offset, offset + 4);
    const size = buf.readUInt32LE(offset + 4);
    if (id === 'data') {
      dataStart = offset + 8;
      dataSize = size;
      break;
    }
    offset += 8 + size + (size % 2);
  }
  if (dataStart < 0 || dataSize <= 0) return null;
  const count = Math.floor(dataSize / 2);
  const out = new Float32Array(count);
  for (let i = 0; i < count; i++) {
    out[i] = buf.readInt16LE(dataStart + i * 2) / 32768;
  }
  return out;
}
