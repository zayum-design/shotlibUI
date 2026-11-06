/**
 * 画幅链路验证入口（vite lib 打包 → node 跑）
 *
 * 验证 2026-11-06「片段生成画幅镜头合同」的前端接线：
 * 四条生成链路的请求体都必须带上 aspectRatio，且取的是与视频提交同一个 helper。
 */
import { generateEpisodesApi } from '@/modules/create/drama/workflow/api/episodeApi';
import { generateSceneShotsApi } from '@/modules/create/drama/workflow/api/shotApi';

let failed = 0;
function check(label: string, actual: unknown, expected: unknown) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a === e) console.log(`  ✅ ${label}`);
  else {
    failed++;
    console.log(`  ❌ ${label}\n     期望: ${e}\n     实际: ${a}`);
  }
}

/** 抓取请求体：stub fetch */
const captured: any[] = [];
// apiRequest 会读 document.cookie（浏览器 API）——node 环境补一个最小桩
(globalThis as any).document = { cookie: '' };
(globalThis as any).fetch = async (url: string, init: any) => {
  captured.push({ url, body: init?.body ? JSON.parse(init.body) : undefined });
  return {
    ok: true,
    status: 200,
    headers: { get: () => null },
    json: async () => ({ success: true, data: { episodes: [] } }),
    text: async () => JSON.stringify({ success: true, data: { episodes: [] } }),
  } as any;
};

async function main() {
  console.log('— 1. 整集片段生成请求体带 aspectRatio');
  await generateEpisodesApi('剧本', [], [], 'deepseek');
  check(
    '/api/creator/episode/generate 带 aspectRatio',
    captured.at(-1)?.body?.aspectRatio,
    '16:9', // 无项目时 getCurrentProjectAspectRatio() 的默认值
  );
  check(
    '请求体仍带既有字段（未回归）',
    typeof captured.at(-1)?.body?.script,
    'string',
  );

  console.log('— 2. instant 场景分镜生成：画幅走 parameters（模板变量来源）');
  // 响应解析失败不影响断言（断言的是请求体），吞掉异常
  const callInstant = async (ratio?: string) => {
    try {
      await generateSceneShotsApi('场景', '描述', [], 'deepseek', undefined, undefined, 15, ratio);
    } catch {
      /* 桩响应不是合法分镜 JSON，解析失败属预期 */
    }
  };
  await callInstant('9:16');
  check(
    'parameters.aspectRatio',
    captured.at(-1)?.body?.parameters?.aspectRatio,
    '9:16',
  );
  check(
    'promptType 未变',
    captured.at(-1)?.body?.promptType,
    'drama/scene-shots-generation',
  );
  await callInstant(undefined);
  check(
    '未传画幅时不塞空字段',
    captured.at(-1)?.body?.parameters?.aspectRatio,
    undefined,
  );

  console.log(failed === 0 ? '\n全部通过 ✅' : `\n失败 ${failed} 项 ❌`);
  if (failed > 0) process.exit(1);
}

void main();
