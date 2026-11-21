/**
 * video-compose.service.spec.ts — 音轨探测三态判定（真实 ffmpeg 行为断言）
 *
 * 背景（2026-11-21 二次复审 S1，critical 回归）：
 * 复读去重那轮把 `probeHasAudio` 从 boolean 改成三态（yes/no/bad），
 * 用来区分「确认无音轨」与「探测失败」。但分支写反了：
 *   `if (!stderr.includes('Audio:')) return 'bad'`
 * 而 **ffmpeg -i 对「有效但没有音轨」的视频同样退出码非 0**，stderr 有流信息
 * 但**不含 `Audio:`** ⇒ 正常的无声片段被判 'bad' ⇒ **每一次合并都中止**。
 *
 * 这类「分支语义写反」的缺陷靠读代码最容易漏，必须靠**真实行为断言**锁住。
 * 本用例直接用 @ffmpeg-installer 的真实二进制生成样本再跑三态判定：
 *   带音轨 → yes / 无音轨 → no（**不是 bad**）/ 损坏 → bad
 */
import { execFile } from 'child_process';
import { promisify } from 'util';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import ffmpegInstaller from '@ffmpeg-installer/ffmpeg';

const execFileAsync = promisify(execFile);
const FFMPEG_PATH = ffmpegInstaller.path || 'ffmpeg';

describe('VideoComposeService 音轨探测三态（真实 ffmpeg）', () => {
  let tmpDir: string;
  let service: any;

  beforeAll(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vc-probe-'));
    // 只测私有方法，不依赖 Nest 注入 ⇒ 直接 new 一个空壳
    const { VideoComposeService } = require('./video-compose.service');
    service = new VideoComposeService({}, {});
  });

  afterAll(() => {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  });

  /** 生成样本：带音轨 / 无音轨 / 损坏文件 */
  async function makeSamples() {
    const withAudio = path.join(tmpDir, 'with_audio.mp4');
    const noAudio = path.join(tmpDir, 'no_audio.mp4');
    const broken = path.join(tmpDir, 'broken.mp4');

    // 1 秒纯色视频 + 1 秒正弦音 ⇒ 带音轨
    await execFileAsync(
      FFMPEG_PATH,
      [
        '-hide_banner', '-loglevel', 'error',
        '-f', 'lavfi', '-i', 'color=c=red:s=64x64:d=1',
        '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1',
        '-shortest', '-y', withAudio,
      ],
      { timeout: 60000 },
    );
    // 1 秒纯色视频 ⇒ 无音轨
    await execFileAsync(
      FFMPEG_PATH,
      [
        '-hide_banner', '-loglevel', 'error',
        '-f', 'lavfi', '-i', 'color=c=blue:s=64x64:d=1',
        '-y', noAudio,
      ],
      { timeout: 60000 },
    );
    // 损坏文件：不是合法 mp4
    fs.writeFileSync(broken, 'this is not a video file at all');

    return { withAudio, noAudio, broken };
  }

  it('带音轨的片段 ⇒ yes', async () => {
    const { withAudio } = await makeSamples();
    await expect(service.probeHasAudio(withAudio)).resolves.toBe('yes');
  });

  it('有效但无音轨的片段 ⇒ no（**绝不能是 bad**：否则每次合并都中止）', async () => {
    const { noAudio } = await makeSamples();
    await expect(service.probeHasAudio(noAudio)).resolves.toBe('no');
  });

  it('损坏/读不出来的文件 ⇒ bad', async () => {
    const { broken } = await makeSamples();
    await expect(service.probeHasAudio(broken)).resolves.toBe('bad');
  });

  it('文件不存在 ⇒ bad（打不开 ⇒ 结果不可信）', async () => {
    await expect(
      service.probeHasAudio(path.join(tmpDir, 'not-exist.mp4')),
    ).resolves.toBe('bad');
  });
});
