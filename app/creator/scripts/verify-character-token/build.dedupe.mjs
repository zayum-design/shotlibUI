import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';
const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../..');
await build({
  root, configFile: false, logLevel: 'error',
  resolve: { alias: { '@': path.resolve(root, 'src') } },
  build: { lib: { entry: path.resolve(here, 'entry.dedupe.ts'), formats: ['cjs'], fileName: () => 'verify.dedupe.cjs' },
    outDir: path.resolve(here, 'out'), emptyOutDir: true, minify: false, target: 'node20' },
});
console.log('build ok');
