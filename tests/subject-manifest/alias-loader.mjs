/**
 * 前端 `@/` 别名解析器（仅本地验证脚本用，随 tests/ 一起不入库）
 *
 * vite 的 alias（@ → app/creator/src）在纯 node 下不存在，
 * 导致 tests/subject-manifest/check-subject-manifest.ts 直接 import 前端源码时失败。
 * 这里用 node 的 module.register 挂一个 resolve 钩子补上该别名。
 *
 * 用法：
 *   node --experimental-strip-types --import ./tests/subject-manifest/register.mjs \
 *     tests/subject-manifest/check-subject-manifest.ts
 */
import { existsSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const SRC = path.resolve(process.cwd(), 'app/creator/src');

export async function resolve(specifier, context, next) {
  if (specifier.startsWith('@/')) {
    const rest = specifier.slice(2);
    const candidates = [
      path.join(SRC, `${rest}.ts`),
      path.join(SRC, `${rest}.tsx`),
      path.join(SRC, rest, 'index.ts'),
      path.join(SRC, rest, 'index.tsx'),
    ];
    for (const candidate of candidates) {
      if (existsSync(candidate)) {
        return next(pathToFileURL(candidate).href, context);
      }
    }
  }
  return next(specifier, context);
}
