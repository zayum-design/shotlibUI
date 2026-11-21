/**
 * MiniMax 适配器单元测试（2026-11-14 稳定版事故修复）
 *
 * 覆盖：
 * 1. transformRequest —— reasoning_effort 注入（省略=上游默认 max 的陷阱）、
 *    max_tokens = 业务值 + reasoningTokenBuffer、且不再被 maxOutputTokens 封顶
 * 2. streamProcess —— OpenAI 兼容 SSE 解析（reasoning_content / 内嵌 <think> 两种思考形态）、
 *    结束标记校验、断流时的诊断信息
 */
import { MiniMaxAdapter } from './minimaxi.adapter';
import { UnifiedModelRequest } from '@/shared/ai/domain/types/unified-request.type';

const REASONING_MODEL = 'MiniMax-M3';
const FLASH_MODEL = 'MiniMax-M3.1-Flash-Preview';

function makeRequest(
  overrides: Partial<UnifiedModelRequest> = {},
): UnifiedModelRequest {
  return {
    modelId: REASONING_MODEL,
    taskType: 'text',
    operation: 'generate',
    input: { text: '你好' },
    ...overrides,
  } as UnifiedModelRequest;
}

async function initAdapter(): Promise<MiniMaxAdapter> {
  process.env.MINIMAX_API_KEY = process.env.MINIMAX_API_KEY || 'sk-minimax-test';
  const adapter = new MiniMaxAdapter();
  await adapter.initialize();
  return adapter;
}

describe('MiniMaxAdapter transformRequest', () => {
  let adapter: MiniMaxAdapter;

  beforeAll(async () => {
    adapter = await initAdapter();
  });

  it('注入变体声明的 reasoning_effort（省略=上游默认 max，必须显式配）', () => {
    const body = adapter.transformRequest(makeRequest({ modelId: REASONING_MODEL }));
    expect(body.reasoning_effort).toBe('low');
    // M3.1 Flash 同样必须显式配 low（否则上游默认 max 狂想吃满输出预算）
    const flash = adapter.transformRequest(makeRequest({ modelId: FLASH_MODEL }));
    expect(flash.reasoning_effort).toBe('low');
  });

  it('max_tokens = 业务值 + 推理缓冲，且不被 maxOutputTokens 封顶', () => {
    // 剧本生成链路传 maxTokens=36000，config.reasoningTokenBuffer=24000 → 60000
    const body = adapter.transformRequest(
      makeRequest({ parameters: { maxTokens: 36000 } }),
    );
    expect(body.max_tokens).toBe(36000 + 24000);
    // 上限 131072（厂商实测可到 524288）→ 60000 不再被封顶
    expect(body.max_tokens).toBeLessThan(131072);
  });

  it('业务显式传参优先于变体默认 reasoning_effort', () => {
    const body = adapter.transformRequest(
      makeRequest({ parameters: { reasoning_effort: 'medium' } }),
    );
    expect(body.reasoning_effort).toBe('medium');
  });

  it('流式不注入变体默认 reasoning_effort（2026-11-21 复审：深度思考端点要保持上游默认 max）', () => {
    // 流式路径（streamProcess）会在 transformRequest 之前置 parameters.stream=true
    const streamed = adapter.transformRequest(
      makeRequest({ parameters: { stream: true } }),
    );
    expect(streamed.reasoning_effort).toBeUndefined();
    // 非流式仍按变体默认注入（保输出预算的老行为不变）
    const sync = adapter.transformRequest(makeRequest());
    expect(sync.reasoning_effort).toBe('low');
    // 业务显式传参在流式下仍然生效（显式优先于一切）
    const explicit = adapter.transformRequest(
      makeRequest({ parameters: { stream: true, reasoning_effort: 'high' } }),
    );
    expect(explicit.reasoning_effort).toBe('high');
  });
});

describe('MiniMaxAdapter streamProcess（OpenAI 兼容 SSE）', () => {
  let adapter: MiniMaxAdapter;
  const originalFetch = global.fetch;

  beforeAll(async () => {
    adapter = await initAdapter();
  });

  afterAll(() => {
    global.fetch = originalFetch;
  });

  function stubSse(payload: string) {
    const encoder = new TextEncoder();
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode(payload));
        controller.close();
      },
    });
    global.fetch = jest.fn(async () => ({
      ok: true,
      status: 200,
      body,
      text: async () => payload,
      json: async () => ({}),
    })) as unknown as typeof fetch;
  }

  async function collect(gen: AsyncGenerator<any, any, undefined>) {
    const events: any[] = [];
    let result: any;
    for (;;) {
      const step = await gen.next();
      if (step.done) {
        result = step.value;
        break;
      }
      events.push(step.value);
    }
    return { events, result };
  }

  it('解析 reasoning_content 与 content 增量，收 [DONE] 正常收尾', async () => {
    stubSse(
      [
        'data: {"choices":[{"delta":{"reasoning_content":"先想一下"}}]}\n\n',
        'data: {"choices":[{"delta":{"content":"答案"}}]}\n\n',
        'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n',
        'data: [DONE]\n\n',
      ].join(''),
    );

    const { events, result } = await collect(
      adapter.streamProcess(makeRequest()),
    );
    expect(events).toEqual([
      { type: 'reasoning', delta: '先想一下' },
      { type: 'content', delta: '答案' },
    ]);
    expect(result.finishReason).toBe('stop');
  });

  it('内嵌 <think> 的思考形态被分流为 reasoning（M3 把思考塞在 content 里）', async () => {
    stubSse(
      [
        'data: {"choices":[{"delta":{"content":"<think>我在推理</think>"}}]}\n\n',
        'data: {"choices":[{"delta":{"content":"正式回答"}}]}\n\n',
        'data: [DONE]\n\n',
      ].join(''),
    );

    const { events } = await collect(adapter.streamProcess(makeRequest()));
    expect(events).toEqual([
      { type: 'reasoning', delta: '我在推理' },
      { type: 'content', delta: '正式回答' },
    ]);
  });

  it('[DONE] 落在 think 缓冲态时尾部不丢（2026-11-21 复审：未闭合 think 的尾巴会被静默丢弃）', async () => {
    // <think> 打开后只有 3 个字（≤ HOLD=7）⇒ 分流器把尾巴**缓存**等下一片补齐
    // 上游恰好在这里发 [DONE] ⇒ 旧实现直接 return（不 flush）⇒ 这 3 个字静默丢失
    stubSse(
      [
        'data: {"choices":[{"delta":{"content":"<think>推理中"}}]}\n\n',
        'data: [DONE]\n\n',
      ].join(''),
    );

    const { events } = await collect(adapter.streamProcess(makeRequest()));
    expect(events).toEqual([{ type: 'reasoning', delta: '推理中' }]);
  });

  it('上游断流（无 [DONE]）抛 UPSTREAM_STREAM_CUTOFF 且带诊断信息', async () => {
    stubSse(
      [
        'data: {"choices":[{"delta":{"reasoning_content":"思考了一点"}}]}\n\n',
        'data: {"choices":[{"delta":{"content":"正文开头"}}]}\n\n',
      ].join(''),
    );

    // 诊断信息：已产出字数 / 末事件 / 帧数 / 总时长
    let err: any;
    try {
      await collect(adapter.streamProcess(makeRequest()));
    } catch (e: any) {
      err = e;
    }
    expect(err.code).toBe('UPSTREAM_STREAM_CUTOFF');
    expect(err.message).toContain('思考5字');
    expect(err.message).toContain('正文4字');
    expect(err.message).toContain('末事件=content');
    expect(err.message).toContain('共2帧');
  });

  it('断流错误仍是可重试（交给基类 streamProcessWithResume 续写）', async () => {
    stubSse('data: {"choices":[{"delta":{"content":"半截"}}]}\n\n');
    let err: any;
    try {
      await collect(adapter.streamProcess(makeRequest()));
    } catch (e: any) {
      err = e;
    }
    expect(err.retryable).toBe(true);
  });
});
