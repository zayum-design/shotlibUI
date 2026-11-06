/**
 * 构建脚本（画幅链路验证）：用 vite lib 模式把验证入口打成 cjs，node 直接跑。
 *
 *   cd app/creator && node scripts/verify-character-token/build.aspect-ratio.mjs \
 *     && node scripts/verify-character-token/out/verify.aspect-ratio.cjs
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
      entry: path.resolve(here, 'entry.aspect-ratio.ts'),
      formats: ['cjs'],
      fileName: () => 'verify.aspect-ratio.cjs',
    },
    outDir: path.resolve(here, 'out'),
    emptyOutDir: true,
    minify: false,
    target: 'node20',
  },
});
console.log('build ok');
