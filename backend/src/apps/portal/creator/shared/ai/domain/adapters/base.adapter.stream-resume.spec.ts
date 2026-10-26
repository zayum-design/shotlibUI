/**
 * 流式断点续传(streamProcessWithResume)单元测试
 *
 * 通过继承 BaseAdapter 并覆盖 streamProcess 注入故障剧本:
 * 每个 scenario 元素是一次尝试的剧本——Chunk 正常产出,Error 在到达时抛出。
 * 覆盖:去重边界 / happy path 零变化 / 正文与思考阶段续传 / AbortError 重试 /
 * 客户端断开与 retryable=false 不重试 / 次数耗尽 / 缓冲冲刷 / 重试间隙断开竞态。
 */
import {
  BaseAdapter,
  stripResumeOverlap,
  STREAM_RESUME_TAIL_CHARS,
} from './base.adapter';
import { ModelException } from '@/shared/ai/domain/exceptions/model.exception';
import type { UnifiedModelRequest } from '@/shared/ai/domain/types/unified-request.type';
import type { StreamProcessResult } from '@/shared/ai/domain/types/model-adapter.type';

type Chunk = { type: 'reasoning' | 'content'; delta: string };
type Step = Chunk | Error;

/** 可注入故障剧本的桩适配器:生产代码调 this.streamProcess,子类覆盖即可拦截 */
class StubAdapter extends BaseAdapter {
  readonly config = {
    modelId: 'stub',
    modelName: 'stub',
    modelType: 'text',
    capabilities: [],
    isAsync: false,
    enabled: true,
  } as any;

  attempts: UnifiedModelRequest[] = [];
  /** 每个元素是一次尝试的剧本 */
  scenario: Step[][] = [];
  /** 每个元素是一次尝试的 finish_reason（不设置则 undefined=上游未下发，走原行为） */
  finishReasons: (string | undefined)[] = [];

  protected async doInitialize() {}
  async healthCheck() {
    return 'healthy' as any;
  }
  async process() {
    throw new Error('unused');
  }
  protected createErrorParser() {
    return {} as any;
  }
  transformRequest() {
    return {};
  }
  transformResponse() {
    return {} as any;
  }

  async *streamProcess(
    request: UnifiedModelRequest,
  ): AsyncGenerator<Chunk, StreamProcessResult, undefined> {
    this.attempts.push(request);
    const script = this.scenario[this.attempts.length - 1] || [];
    for (const step of script) {
      if (step instanceof Error) throw step;
      yield step;
    }
    return { finishReason: this.finishReasons[this.attempts.length - 1] };
  }
}

const stall = () =>
  new ModelException('上游模型流停滞', 'UPSTREAM_STREAM_CUTOFF', 502, true);

function baseRequest(signal?: AbortSignal): UnifiedModelRequest {
  return {
    modelId: 'stub',
    taskType: 'text',
    operation: 'generate',
    input: { text: '原始任务' },
    systemPrompt: '系统提示',
    parameters: { temperature: 0.8, maxTokens: 36000 },
    options: signal ? { timeout: 2400000, abortSignal: signal } : undefined,
  };
}

async function collect(gen: AsyncGenerator<Chunk>): Promise<Chunk[]> {
  const out: Chunk[] = [];
  for await (const ev of gen) out.push(ev);
  return out;
}

function joined(events: Chunk[], type: 'reasoning' | 'content'): string {
  return events.filter((e) => e.type === type).map((e) => e.delta).join('');
}

/** 收集事件并保留生成器 return 值（finish_reason）：手动 next 循环，for-await 拿不到 return */
async function collectWithResult(
  gen: AsyncGenerator<Chunk, StreamProcessResult, undefined>,
): Promise<{ events: Chunk[]; result: StreamProcessResult }> {
  const events: Chunk[] = [];
  const it = gen[Symbol.asyncIterator]();
  for (;;) {
    const { value, done } = await it.next();
    if (done) return { events, result: value as StreamProcessResult };
    events.push(value as Chunk);
  }
}

describe('stripResumeOverlap 重叠去重', () => {
  it('完全重复:裁光', () => {
    expect(stripResumeOverlap('ABCDEF', 'CDEF')).toBe('');
  });
  it('部分重复:裁掉重叠前缀', () => {
    expect(stripResumeOverlap('ABCD', 'CDEFG')).toBe('EFG');
  });
  it('无重复:原文返回', () => {
    expect(stripResumeOverlap('AAAA', 'BBBB')).toBe('BBBB');
  });
  it('空串边界:不崩', () => {
    expect(stripResumeOverlap('', 'XY')).toBe('XY');
    expect(stripResumeOverlap('AB', '')).toBe('');
  });
});

describe('streamProcessWithResume 断点续传', () => {
  it('happy path:单剧本成功,事件逐个相等,attempts=1(零行为变化)', async () => {
    const stub = new StubAdapter();
    stub.scenario = [
      [
        { type: 'reasoning', delta: '思' },
        { type: 'content', delta: '正文' },
      ],
    ];
    const events = await collect(
      stub.streamProcessWithResume(baseRequest()) as AsyncGenerator<Chunk>,
    );
    expect(events).toEqual([
      { type: 'reasoning', delta: '思' },
      { type: 'content', delta: '正文' },
    ]);
    expect(stub.attempts.length).toBe(1);
  });

  it('正文阶段续传+重叠去重:裁掉重复前缀,content 无重复', async () => {
    const stub = new StubAdapter();
    stub.scenario = [
      [
        { type: 'reasoning', delta: '思' },
        { type: 'content', delta: 'ABCD' },
        stall(),
      ],
      [{ type: 'content', delta: 'CDEFG' }, { type: 'content', delta: 'H' }],
    ];
    const events = await collect(
      stub.streamProcessWithResume(baseRequest()) as AsyncGenerator<Chunk>,
    );
    // 下游 content 拼接 = ABCD + EF G + H,无重复
    expect(joined(events, 'content')).toBe('ABCDEFGH');
    // 含续传心跳提示
    expect(joined(events, 'reasoning')).toContain('自动断点续传');
    // 续传请求 text 含回注标记与正文尾部,且以原文开头
    const resumeText = stub.attempts[1].input.text || '';
    expect(resumeText.startsWith('原始任务')).toBe(true);
    expect(resumeText).toContain('<<<已输出正文末尾>>>');
    expect(resumeText).toContain('ABCD');
  });

  it('思考阶段续传:回注思考尾部,content 不去重直接透传', async () => {
    const stub = new StubAdapter();
    stub.scenario = [
      [{ type: 'reasoning', delta: '思考中' }, stall()],
      [{ type: 'reasoning', delta: '继续' }, { type: 'content', delta: '正文' }],
    ];
    const events = await collect(
      stub.streamProcessWithResume(baseRequest()) as AsyncGenerator<Chunk>,
    );
    expect(joined(events, 'content')).toBe('正文');
    const resumeText = stub.attempts[1].input.text || '';
    expect(resumeText).toContain('<<<已思考内容末尾>>>');
    expect(resumeText).toContain('思考中');
  });

  it('原生 AbortError(signal 未中止)→ 重试', async () => {
    const stub = new StubAdapter();
    const abortErr = Object.assign(new Error('This operation was aborted'), {
      name: 'AbortError',
    });
    stub.scenario = [
      [{ type: 'content', delta: 'AB' }, abortErr],
      [{ type: 'content', delta: '正文续' }],
    ];
    const events = await collect(
      stub.streamProcessWithResume(baseRequest()) as AsyncGenerator<Chunk>,
    );
    expect(stub.attempts.length).toBe(2);
    expect(joined(events, 'content')).toContain('正文续');
  });

  it('客户端已断开(abortSignal.aborted)→ 首轮循环开头检查直接抛出,attempts=0(未发起请求)', async () => {
    const stub = new StubAdapter();
    const controller = new AbortController();
    controller.abort(); // 先置 aborted
    stub.scenario = [[{ type: 'content', delta: 'x' }]];
    await expect(
      collect(
        stub.streamProcessWithResume(baseRequest(controller.signal)) as AsyncGenerator<Chunk>,
      ),
    ).rejects.toThrow('客户端已断开');
    // 竞态防护:发起请求前检查,客户端已断开则不浪费一次上游调用
    expect(stub.attempts.length).toBe(0);
  });

  it('retryable=false 的 ModelException → 不重试直接抛出', async () => {
    const stub = new StubAdapter();
    const filtered = new ModelException('内容被过滤', 'CONTENT_FILTERED', 400, false);
    stub.scenario = [[filtered]];
    await expect(
      collect(stub.streamProcessWithResume(baseRequest()) as AsyncGenerator<Chunk>),
    ).rejects.toThrow('内容被过滤');
    expect(stub.attempts.length).toBe(1);
  });

  it('次数耗尽:三剧本全 stall → 重抛最后一次的原始 stall 错误,attempts=3', async () => {
    const stub = new StubAdapter();
    stub.scenario = [[stall()], [stall()], [stall()]];
    await expect(
      collect(stub.streamProcessWithResume(baseRequest()) as AsyncGenerator<Chunk>),
    ).rejects.toThrow('上游模型流停滞');
    expect(stub.attempts.length).toBe(3);
  });

  it('去重缓冲 <2000 字符:流结束一次冲刷,content 完整不丢', async () => {
    const stub = new StubAdapter();
    // 剧本1 产出较长 content 后 stall;剧本2 重复回注尾部,总输出远小于 2000
    const first = 'X'.repeat(STREAM_RESUME_TAIL_CHARS) + 'UNIQUE_TAIL';
    stub.scenario = [
      [{ type: 'content', delta: first }, stall()],
      [{ type: 'content', delta: 'UNIQUE_TAIL' + 'MORE' }],
    ];
    const events = await collect(
      stub.streamProcessWithResume(baseRequest()) as AsyncGenerator<Chunk>,
    );
    // 剧本2 的重复 UNIQUE_TAIL 被裁,只保留 MORE
    expect(joined(events, 'content')).toBe(first + 'MORE');
  });

  it('重试间隙(sleep 后)客户端断开:下轮循环开头检查抛出,attempts 不再增加', async () => {
    const stub = new StubAdapter();
    const controller = new AbortController();
    stub.scenario = [
      [{ type: 'content', delta: 'AB' }, stall()],
      // 第二轮发起前先 abort,模拟用户在 1s 重试间隙断开
    ];
    const gen = stub.streamProcessWithResume(baseRequest(controller.signal));
    // 逐条消费到第一轮彻底结束(catch 进入重试 sleep 前的最后一个 yield 是心跳)
    let firstValue: IteratorResult<Chunk> | undefined;
    do {
      firstValue = await gen.next();
    } while (!firstValue.done && !firstValue.value.delta.includes('自动断点续传'));
    // 此刻生成器正停在 sleep(1s)内:在重试间隙断开
    controller.abort();
    await expect(collect(gen as AsyncGenerator<Chunk>)).rejects.toThrow(
      '客户端已断开',
    );
    expect(stub.attempts.length).toBe(1); // 未发起第二次
  });

  // ===== finish_reason=length 截断纳入续传（kimi-k3 思考吃满 max_tokens 预算治理）=====

  it('length+思考空(思考吃满预算):回注思考尾部+止思指令重试,attempts=2', async () => {
    const stub = new StubAdapter();
    stub.scenario = [
      [{ type: 'reasoning', delta: '长思考' }],
      [{ type: 'content', delta: '正文' }],
    ];
    stub.finishReasons = ['length', undefined];
    const events = await collect(
      stub.streamProcessWithResume(baseRequest()) as AsyncGenerator<Chunk>,
    );
    expect(stub.attempts.length).toBe(2);
    expect(joined(events, 'content')).toBe('正文');
    // 续传心跳:截断文案(区别于断流的「自动断点续传」)
    expect(joined(events, 'reasoning')).toContain('输出达到长度上限被截断');
    const resumeText = stub.attempts[1].input.text || '';
    expect(resumeText).toContain('<<<已思考内容末尾>>>');
    expect(resumeText).toContain('长思考');
    // 止思指令:防止重试再跑满长思考白耗预算
    expect(resumeText).toContain('立即停止思考');
  });

  it('length+正文有:正文续传指令,重叠去重生效,最终 return 携带 finishReason', async () => {
    const stub = new StubAdapter();
    stub.scenario = [
      [{ type: 'content', delta: 'ABCD' }],
      [{ type: 'content', delta: 'CDEFG' }],
    ];
    stub.finishReasons = ['length', 'stop'];
    const { events, result } = await collectWithResult(
      stub.streamProcessWithResume(baseRequest()),
    );
    expect(stub.attempts.length).toBe(2);
    expect(joined(events, 'content')).toBe('ABCDEFG');
    const resumeText = stub.attempts[1].input.text || '';
    expect(resumeText).toContain('<<<已输出正文末尾>>>');
    expect(resumeText).toContain('输出长度达到上限被截断');
    expect(result).toEqual({ finishReason: 'stop' });
  });

  it('length 三次耗尽:抛 OUTPUT_TRUNCATED_BY_LENGTH,attempts=3,消息含思考/正文字符数', async () => {
    const stub = new StubAdapter();
    stub.scenario = [
      [{ type: 'reasoning', delta: '思' }],
      [{ type: 'content', delta: '半' }],
      [{ type: 'content', delta: '截' }],
    ];
    stub.finishReasons = ['length', 'length', 'length'];
    await expect(
      collect(stub.streamProcessWithResume(baseRequest()) as AsyncGenerator<Chunk>),
    ).rejects.toThrow(/长度上限.*思考1字\/正文2字/);
    expect(stub.attempts.length).toBe(3);
  });

  it('finish_reason=stop:原行为不触发续传,事件逐字节相等,return 携带 finishReason', async () => {
    const stub = new StubAdapter();
    stub.scenario = [[{ type: 'content', delta: '正文' }]];
    stub.finishReasons = ['stop'];
    const { events, result } = await collectWithResult(
      stub.streamProcessWithResume(baseRequest()),
    );
    expect(events).toEqual([{ type: 'content', delta: '正文' }]);
    expect(stub.attempts.length).toBe(1);
    expect(result).toEqual({ finishReason: 'stop' });
  });

  it('未带 finish_reason(undefined):原行为不触发续传,return finishReason 为 undefined', async () => {
    const stub = new StubAdapter();
    stub.scenario = [[{ type: 'content', delta: '正文' }]];
    const { events, result } = await collectWithResult(
      stub.streamProcessWithResume(baseRequest()),
    );
    expect(events).toEqual([{ type: 'content', delta: '正文' }]);
    expect(stub.attempts.length).toBe(1);
    expect(result).toEqual({ finishReason: undefined });
  });

  it('length 续传后再遇断流:中断原因逐轮刷新,第三轮指令按断流语义(不残留 length)', async () => {
    const stub = new StubAdapter();
    stub.scenario = [
      [{ type: 'reasoning', delta: '思' }],
      [{ type: 'content', delta: '正文' }, stall()],
      [{ type: 'content', delta: '续' }],
    ];
    stub.finishReasons = ['length', undefined, undefined];
    const events = await collect(
      stub.streamProcessWithResume(baseRequest()) as AsyncGenerator<Chunk>,
    );
    expect(stub.attempts.length).toBe(3);
    expect(joined(events, 'content')).toBe('正文续');
    // 第二轮指令:第一轮 length+思考空 → 止思指令
    expect(stub.attempts[1].input.text).toContain('立即停止思考');
    // 第三轮指令:第二轮是断流(catch 刷新为 stream-cut) → 断流正文续传文案
    expect(stub.attempts[2].input.text).toContain('因网络中断');
    expect(stub.attempts[2].input.text).not.toContain('输出长度达到上限');
  });
});
