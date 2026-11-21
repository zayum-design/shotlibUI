/**
 * oMLX 适配器单元测试
 *
 * 覆盖三块协议层逻辑：
 * 1. transformRequest —— Anthropic Messages 请求体（system 独立字段 / max_tokens 必填与封顶 /
 *    思考开关由 variant.reasoning 驱动且可被调用方覆盖）
 * 2. transformResponse —— text/thinking 分流提取 + token 用量映射
 * 3. streamProcess —— Anthropic SSE 事件解析（text_delta/thinking_delta/message_stop），
 *    以及 stop_reason=max_tokens → finishReason=length 的归一化、断流抛错
 */
import { OmlxAdapter } from './omlx.adapter';
import { UnifiedModelRequest } from '@/shared/ai/domain/types/unified-request.type';

const REASONING_MODEL = 'Qwen3.5-122B-A10B-4bit';
const NON_REASONING_MODEL = 'Qwen3-Coder-Next-MLX-4bit';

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

async function initAdapter(): Promise<OmlxAdapter> {
  process.env.OMLX_API_KEY = process.env.OMLX_API_KEY || 'sk-omlx-test';
  const adapter = new OmlxAdapter();
  await adapter.initialize();
  return adapter;
}

describe('OmlxAdapter transformRequest', () => {
  let adapter: OmlxAdapter;

  beforeAll(async () => {
    adapter = await initAdapter();
  });

  it('生成 Anthropic Messages 请求体：model/max_tokens/messages 三件套', () => {
    const body = adapter.transformRequest(makeRequest());
    expect(body.model).toBe(REASONING_MODEL);
    expect(body.messages).toEqual([{ role: 'user', content: '你好' }]);
    // Anthropic 协议 max_tokens 必填
    expect(typeof body.max_tokens).toBe('number');
    expect(body.max_tokens).toBeGreaterThan(0);
  });

  it('systemPrompt 走独立 system 字段（不放进 messages）', () => {
    const body = adapter.transformRequest(
      makeRequest({ systemPrompt: '你是编剧' }),
    );
    expect(body.system).toBe('你是编剧');
    expect(
      body.messages.some((m: any) => m.role === 'system'),
    ).toBe(false);
  });

  it('messages 里的 system 角色上提为 system 字段', () => {
    const body = adapter.transformRequest(
      makeRequest({
        systemPrompt: '规则A',
        input: {
          messages: [
            { role: 'system', content: '规则B' },
            { role: 'user', content: '问题' },
          ] as any,
        },
      }),
    );
    expect(body.system).toContain('规则A');
    expect(body.system).toContain('规则B');
    expect(body.messages).toEqual([{ role: 'user', content: '问题' }]);
  });

  it('max_tokens 超过变体上限时按 model.json maxOutputTokens 封顶', () => {
    const body = adapter.transformRequest(
      makeRequest({ parameters: { maxTokens: 999999 } }),
    );
    expect(body.max_tokens).toBe(32768);
  });

  it('思考开关由 variant.reasoning 驱动（配置驱动，不按模型名推断）', () => {
    const reasoningBody = adapter.transformRequest(
      makeRequest({ modelId: REASONING_MODEL }),
    );
    expect(reasoningBody.chat_template_kwargs.enable_thinking).toBe(true);

    const plainBody = adapter.transformRequest(
      makeRequest({ modelId: NON_REASONING_MODEL }),
    );
    expect(plainBody.chat_template_kwargs.enable_thinking).toBe(false);
  });

  it('调用方显式参数可覆盖思考开关（enableThinking / thinking.type）', () => {
    const off = adapter.transformRequest(
      makeRequest({ parameters: { enableThinking: false } }),
    );
    expect(off.chat_template_kwargs.enable_thinking).toBe(false);

    const disabled = adapter.transformRequest(
      makeRequest({ parameters: { thinking: { type: 'disabled' } } }),
    );
    expect(disabled.chat_template_kwargs.enable_thinking).toBe(false);

    const on = adapter.transformRequest(
      makeRequest({
        modelId: NON_REASONING_MODEL,
        parameters: { thinking: { type: 'enabled' } },
      }),
    );
    expect(on.chat_template_kwargs.enable_thinking).toBe(true);
  });

  it('采样参数按 Anthropic 字段名透传', () => {
    const body = adapter.transformRequest(
      makeRequest({
        parameters: { temperature: 0.8, topP: 0.9, topK: 20 },
      }),
    );
    expect(body.temperature).toBe(0.8);
    expect(body.top_p).toBe(0.9);
    expect(body.top_k).toBe(20);
  });

  it('超时下限取 model.json 的 requestTimeoutMs（慢速本地模型不被短超时掐断）', async () => {
    const calls: any[] = [];
    (adapter as any).fetchWithTimeout = async (_url: string, opts: any) => {
      calls.push(opts);
      return {
        ok: true,
        status: 200,
        json: async () => ({
          content: [{ type: 'text', text: 'x' }],
          stop_reason: 'end_turn',
        }),
      } as any;
    };

    // 调用方 10 分钟 < 模型预算 60 分钟 → 按预算放宽
    await adapter.process(
      makeRequest({ parameters: { maxTokens: 64 }, options: { timeout: 600000 } }),
    );
    expect(calls[0].timeout).toBe(3600000);

    // 调用方给得更大 → 尊重调用方
    await adapter.process(
      makeRequest({
        parameters: { maxTokens: 64 },
        options: { timeout: 5400000 },
      }),
    );
    expect(calls[1].timeout).toBe(5400000);
  });
});

describe('OmlxAdapter transformResponse', () => {
  let adapter: OmlxAdapter;

  beforeAll(async () => {
    adapter = await initAdapter();
  });

  it('提取 text 块为正文、thinking 块为思考内容', () => {
    const res = adapter.transformResponse({
      content: [
        { type: 'thinking', thinking: '先想一下' },
        { type: 'text', text: '最终答案' },
      ],
      stop_reason: 'end_turn',
      usage: { input_tokens: 12, output_tokens: 30 },
    });
    expect(res.success).toBe(true);
    expect(res.data.content).toBe('最终答案');
    expect(res.data.extra?.reasoningContent).toBe('先想一下');
    expect(res.metadata.tokens).toEqual({
      prompt: 12,
      completion: 30,
      total: 42,
    });
  });

  it('多段文本按顺序拼接', () => {
    const res = adapter.transformResponse({
      content: [
        { type: 'text', text: '第一段' },
        { type: 'text', text: '第二段' },
      ],
      stop_reason: 'end_turn',
    });
    expect(res.data.content).toBe('第一段第二段');
  });

  it('只有思考没有正文时正文为空且不报错（思考吃满预算场景）', () => {
    const res = adapter.transformResponse({
      content: [{ type: 'thinking', thinking: '想了很久' }],
      stop_reason: 'max_tokens',
      usage: { input_tokens: 5, output_tokens: 200 },
    });
    expect(res.success).toBe(true);
    expect(res.data.content).toBe('');
    expect(res.data.extra?.reasoningContent).toBe('想了很久');
  });
});

describe('OmlxAdapter streamProcess（Anthropic SSE）', () => {
  let adapter: OmlxAdapter;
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

  it('解析 text_delta / thinking_delta 并以 message_stop 收尾', async () => {
    stubSse(
      [
        'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":10}}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"想一下"}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"答案"}}\n\n',
        'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":20}}\n\n',
        'event: message_stop\ndata: {"type":"message_stop"}\n\n',
      ].join(''),
    );

    const { events, result } = await collect(
      adapter.streamProcess(makeRequest()),
    );
    expect(events).toEqual([
      { type: 'reasoning', delta: '想一下' },
      { type: 'content', delta: '答案' },
    ]);
    expect(result.finishReason).toBe('end_turn');
  });

  it('stop_reason=max_tokens 归一化为 length（供断点续传层识别截断）', async () => {
    stubSse(
      [
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"半截"}}\n\n',
        'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"max_tokens"}}\n\n',
        'event: message_stop\ndata: {"type":"message_stop"}\n\n',
      ].join(''),
    );

    const { result } = await collect(adapter.streamProcess(makeRequest()));
    expect(result.finishReason).toBe('length');
  });

  it('缺少 message_stop（上游断流）抛 UPSTREAM_STREAM_CUTOFF，不把截断当成功', async () => {
    stubSse(
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"半截"}}\n\n',
    );

    await expect(
      collect(adapter.streamProcess(makeRequest())),
    ).rejects.toMatchObject({ code: 'UPSTREAM_STREAM_CUTOFF' });
  });

  it('ping / content_block_start 等非增量事件被忽略', async () => {
    stubSse(
      [
        'event: ping\ndata: {"type":"ping"}\n\n',
        'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"正文"}}\n\n',
        'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
        'event: message_stop\ndata: {"type":"message_stop"}\n\n',
      ].join(''),
    );

    const { events } = await collect(adapter.streamProcess(makeRequest()));
    expect(events).toEqual([{ type: 'content', delta: '正文' }]);
  });
});
