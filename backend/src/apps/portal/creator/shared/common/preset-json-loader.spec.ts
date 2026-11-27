/**
 * preset-json-loader.spec.ts — 预设 JSON 健壮读取（2026-11-23 用户实测事故的回归网）
 *
 * 事故现象：开发期 nest watch 复制 assets 时把 `dist/assets/.../agent-types.json`
 * **先清空再写入**，后端在复制窗口内首次读取 → 读到 0 字节 → JSON.parse 抛错
 * → 走进「读取失败 → 回退兜底数组」分支，而兜底数组只有 2 个电影风格
 * ⇒ **step1 的电影风格/子风格/画风选择器几乎全空**，且因结果被进程内缓存，
 * **不重启后端就一直坏着**。
 *
 * 本 spec 固化三条规则：
 * 1. dist 为空（0 字节）时必须回退到 src 的完整数据，而不是降级；
 * 2. dist 有效时优先用 dist；
 * 3. 全部候选都坏时返回 null（由调用方决定兜底，绝不静默给出残缺数据）。
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { loadPresetJson } from './preset-json-loader';

const REL = 'assets/presets/drama/workflow/probe.json';

function makeRoot(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'preset-loader-'));
  for (const dir of ['dist', 'src']) {
    fs.mkdirSync(path.join(root, dir, 'assets/presets/drama/workflow'), {
      recursive: true,
    });
  }
  return root;
}

describe('loadPresetJson', () => {
  let root: string;

  beforeEach(() => {
    root = makeRoot();
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('dist 有效时优先返回 dist 的内容', () => {
    fs.writeFileSync(path.join(root, 'dist', REL), JSON.stringify({ from: 'dist' }));
    fs.writeFileSync(path.join(root, 'src', REL), JSON.stringify({ from: 'src' }));

    expect(loadPresetJson<any>(REL, { cwd: root })).toEqual({ from: 'dist' });
  });

  it('dist 为 0 字节（复制窗口被截断）时回退到 src 的完整数据', () => {
    // 复刻事故：dist 被清空、src 完好
    fs.writeFileSync(path.join(root, 'dist', REL), '');
    fs.writeFileSync(path.join(root, 'src', REL), JSON.stringify({ from: 'src' }));

    expect(loadPresetJson<any>(REL, { cwd: root })).toEqual({ from: 'src' });
  });

  it('dist 是非法 JSON 时回退到 src', () => {
    fs.writeFileSync(path.join(root, 'dist', REL), '{"broken":');
    fs.writeFileSync(path.join(root, 'src', REL), JSON.stringify({ from: 'src' }));

    expect(loadPresetJson<any>(REL, { cwd: root })).toEqual({ from: 'src' });
  });

  it('dist 与 src 都不可用时返回 null（交调用方兜底，不静默给残缺数据）', () => {
    fs.writeFileSync(path.join(root, 'dist', REL), '');
    fs.writeFileSync(path.join(root, 'src', REL), '');

    expect(loadPresetJson(REL, { cwd: root, retries: 2, retryDelayMs: 1 })).toBeNull();
  });

  it('文件不存在时返回 null', () => {
    expect(
      loadPresetJson('assets/presets/drama/workflow/__not_exist__.json', {
        cwd: root,
        retries: 1,
        retryDelayMs: 1,
      }),
    ).toBeNull();
  });
});
