import * as fs from 'fs';
import * as path from 'path';

/**
 * 预设 JSON 的健壮读取（dist 优先 / src 回退 / 竞态重试）
 *
 * ## 为什么需要它
 *
 * 开发期 nest watch 的 assets 复制是「删除旧文件 → 写入新文件」，复制窗口内
 * `dist/assets/.../xxx.json` 会出现**空文件（0 字节）或短暂不存在**。后端若在
 * 这个窗口里首次读取该文件，`JSON.parse('')` 会抛 SyntaxError，于是走进
 * 「读取失败 → 回退到兜底数组」的分支——而兜底数组只有 2 个电影风格
 * ⇒ **step1 的电影风格/子风格/画风选择器几乎全空**，且因为结果被进程内缓存，
 * **不重启后端就一直坏着**（2026-11-23 用户实测踩到）。
 *
 * ## 读取策略
 *
 * 1. 候选路径依次尝试：`dist/<rel>` → `src/<rel>`；
 * 2. 每个候选重试 N 次（默认 3 次、间隔 80ms），覆盖复制窗口；
 * 3. **空文件视为失败**（0 字节不是有效 JSON）→ 继续重试；
 * 4. 解析成功即返回并由调用方缓存；
 * 5. 全部候选都失败 → 返回 `null`，由调用方决定兜底策略
 *    （**不要**用一个只有两项的残缺数组去覆盖完整数据）。
 *
 * @param relativePath 相对 backend 根目录的路径，如
 *                      `assets/presets/drama/workflow/agent-types.json`
 * @param options retries / retryDelayMs / cwd（cwd 供单测注入临时目录）
 * @returns 解析成功的数据；全部失败返回 null
 */
export function loadPresetJson<T = unknown>(
  relativePath: string,
  options?: { retries?: number; retryDelayMs?: number; cwd?: string },
): T | null {
  const retries = options?.retries ?? 3;
  const retryDelayMs = options?.retryDelayMs ?? 80;
  const root = options?.cwd ?? process.cwd();

  const candidates = [
    path.join(root, 'dist', relativePath),
    path.join(root, 'src', relativePath),
  ];

  for (const candidate of candidates) {
    for (let attempt = 0; attempt < retries; attempt++) {
      try {
        if (!fs.existsSync(candidate)) break; // 该候选不存在 → 直接换下一个
        const raw = fs.readFileSync(candidate, 'utf-8');
        // 空文件＝复制窗口内被截断，不是合法 JSON → 重试
        if (!raw || !raw.trim()) {
          if (attempt < retries - 1) sleep(retryDelayMs);
          continue;
        }
        return JSON.parse(raw) as T;
      } catch (error) {
        // 解析失败或读失败（ENOENT/EBUSY 等）→ 重试；重试用尽后换下一个候选
        if (attempt < retries - 1) {
          sleep(retryDelayMs);
          continue;
        }
        console.warn(
          `[PresetJsonLoader] 读取预设失败（重试 ${retries} 次后）: ${candidate} - ${
            (error as Error)?.message ?? error
          }`,
        );
      }
    }
  }

  return null;
}

/** 同步等待（毫秒）——用于读取重试的退避间隔 */
function sleep(ms: number): void {
  const shared = new SharedArrayBuffer(4);
  Atomics.wait(new Int32Array(shared), 0, 0, ms);
}
