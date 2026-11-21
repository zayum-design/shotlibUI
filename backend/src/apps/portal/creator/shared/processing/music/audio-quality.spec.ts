import { detectWhiteNoise, trimAudioTail } from './audio-quality';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const SR = 16000;

/** 合成 16bit PCM 单声道 wav：前 musicSec 秒为有调性的音乐，之后为白噪声 */
function makeWav(filePath: string, musicSec: number, noiseSec: number): void {
  const total = SR * (musicSec + noiseSec);
  const samples = new Float32Array(total);
  let seed = 12345;
  const rand = () => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed / 0x3fffffff - 1;
  };
  for (let i = 0; i < total; i++) {
    const t = i / SR;
    if (i < musicSec * SR) {
      const env = 0.35 + 0.3 * Math.sin(2 * Math.PI * 0.6 * t);
      let v = 0;
      for (const [f, a] of [[220, 1], [330, 0.6], [440, 0.35]] as const) {
        v += a * Math.sin(2 * Math.PI * f * t);
      }
      samples[i] = v * env * 0.2;
    } else {
      samples[i] = rand() * 0.13;
    }
  }
  let peak = 0;
  for (const s of samples) peak = Math.max(peak, Math.abs(s));
  const scale = peak > 0 ? 0.95 / peak : 1;
  const pcm = Buffer.alloc(total * 2);
  for (let i = 0; i < total; i++) {
    pcm.writeInt16LE(Math.round(samples[i] * scale * 32767), i * 2);
  }
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(SR, 24);
  header.writeUInt32LE(SR * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(pcm.length, 40);
  fs.writeFileSync(filePath, Buffer.concat([header, pcm]));
}

describe('audio-quality 音频质量自检', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'audio-qc-spec-'));

  afterAll(() => {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  });

  it('整段恒定白噪声 → 判定为不可用', async () => {
    const file = path.join(dir, 'noise.wav');
    makeWav(file, 0, 20);
    const r = await detectWhiteNoise(file);
    expect(r.suspectedWhiteNoise).toBe(true);
  });

  it('音乐 + 尾部噪声 → 定位尾部起点并可裁剪', async () => {
    const file = path.join(dir, 'tail.wav');
    makeWav(file, 20, 20);
    const r = await detectWhiteNoise(file);
    expect(r.suspectedWhiteNoise).toBe(false);
    expect(r.noiseTailStartSec).toBeDefined();
    expect(r.noiseTailStartSec!).toBeGreaterThan(15);
    expect(r.noiseTailStartSec!).toBeLessThan(25);

    const out = path.join(dir, 'trimmed.mp3');
    const ok = await trimAudioTail(file, r.noiseTailStartSec!, out);
    expect(ok).toBe(true);
    expect(fs.statSync(out).size).toBeGreaterThan(1000);
  });

  it('纯音乐（尾部短留白）→ 不裁剪', async () => {
    const file = path.join(dir, 'music.wav');
    // 30 秒音乐 + 2 秒留白（不足 4 秒尾部阈值）
    makeWav(file, 30, 2);
    const r = await detectWhiteNoise(file);
    expect(r.suspectedWhiteNoise).toBe(false);
    expect(r.noiseTailStartSec).toBeUndefined();
  });
});
