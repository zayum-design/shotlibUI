/**
 * 构建脚本：用 vite lib 模式把验证入口打成 cjs，node 直接跑。
 *
 * 前端没有测试框架（无 vitest/jest），需要断言真实解析链时用这个：
 *   cd app/creator && node scripts/verify-character-token/build.mjs && node scripts/verify-character-token/out/verify.cjs
 *
 * 产物目录 out/ 是构建副产物，已在 .gitignore 口径外（提交前请勿带上）。
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../..');

await build({
  root,
  configFile: false,
  logLevel: 'warn',
  resolve: {
    alias: { '@': path.resolve(root, 'src') },
  },
  build: {
    lib: {
      entry: path.resolve(here, 'entry.ts'),
      formats: ['cjs'],
      fileName: () => 'verify.cjs',
    },
    outDir: path.resolve(here, 'out'),
    emptyOutDir: true,
    minify: false,
    target: 'node20',
  },
});
console.log('build ok');
