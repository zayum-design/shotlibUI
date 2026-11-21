import { Injectable } from '@nestjs/common';
import * as fs from 'fs';
import * as path from 'path';
import { BaseAdapter } from '@/shared/ai/domain/adapters/base.adapter';
import {
  createThinkTagSplitter,
  UPSTREAM_SSE_IDLE_TIMEOUT_MS,
} from '@/shared/ai/domain/adapters/base.adapter';
import { UnifiedModelRequest } from '@/shared/ai/domain/types/unified-request.type';
import { UnifiedModelResponse } from '@/shared/ai/domain/types/unified-response.type';
import {
  AdapterConfig,
  StreamProcessResult,
} from '@/shared/ai/domain/types/model-adapter.type';
import {
  HealthStatus,
  ModelCapability,
} from '@/shared/ai/domain/types/task-status.enum';
import {
  ModelException,
  ModelTimeoutException,
} from '@/shared/ai/domain/exceptions/model.exception';
import { MiniMaxErrorParser } from './error-parser';
import { sanitizeErrorMessage } from '@core/common/utils/sanitize-error.util';

/**
 * MiniMax 文本模型适配器
 * API 文档: https://platform.minimaxi.com/docs/llms.txt
 * 支持模型: MiniMax-M2.7, MiniMax-M2.7-highspeed
 * 协议: OpenAI 兼容 (/v1/chat/completions)
 */
@Injectable()
export class MiniMaxAdapter extends BaseAdapter {
  readonly config: AdapterConfig = {
    modelId: 'minimax',
    modelName: 'MiniMax',
    modelType: 'text',
    capabilities: [
      ModelCapability.TEXT_GENERATION,
      ModelCapability.TEXT_CHAT,
      ModelCapability.TEXT_SUMMARIZATION,
      ModelCapability.TEXT_TRANSLATION,
      ModelCapability.TEXT_ANALYSIS,
    ],
    isAsync: false,
    enabled: true,
    apiKeyEnv: 'MINIMAX_API_KEY',
    baseUrl: 'https://api.minimaxi.com/v1',
  };

  private apiKey: string = '';
  private variantBaseUrlMap = new Map<string, string>();
  /** 推理模型集合（配置驱动：model.json variant.reasoning=true，如 MiniMax-M2.7） */
  private reasoningModelSet = new Set<string>();
  /** 各变体最大输出 token 上限（model.json variant.maxOutputTokens） */
  private variantMaxOutputTokensMap = new Map<string, number>();
  /** 各变体默认思考深度（model.json variant.reasoningEffort，业务未显式指定时生效） */
  private variantReasoningEffortMap = new Map<string, string>();
  /** 推理模型追加的输出预算（model.json config.reasoningTokenBuffer） */
  private reasoningTokenBuffer = 0;

  protected createErrorParser(): MiniMaxErrorParser {
    return new MiniMaxErrorParser();
  }

  protected async doInitialize(): Promise<void> {
    this.apiKey = this.getApiKey();

    const configPath = path.resolve(__dirname, 'model.json');
    if (fs.existsSync(configPath)) {
      const modelConfig = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
      this.config.variants =
        modelConfig.variants?.filter(
          (v: any) => v.enabled !== false && v.type === 'text',
        ) || [];
      for (const variant of this.config.variants || []) {
        this.variantBaseUrlMap.set(
          variant.id,
          variant.baseUrl || this.config.baseUrl!,
        );
        // 推理模型由配置声明，禁止在代码中用 includes() 推断
        if ((variant as any).reasoning === true) {
          this.reasoningModelSet.add(variant.id);
        }
        if (typeof (variant as any).maxOutputTokens === 'number') {
          this.variantMaxOutputTokensMap.set(
            variant.id,
            (variant as any).maxOutputTokens,
          );
        }
        // 变体默认思考深度（如 MiniMax-M3 默认 low：未约束的推理链会耗尽
        // 输出预算导致正文为空/JSON 截断，见 model.json variant.reasoningEffort）
        if (typeof (variant as any).reasoningEffort === 'string') {
          this.variantReasoningEffortMap.set(
            variant.id,
            (variant as any).reasoningEffort,
          );
        }
      }
      this.reasoningTokenBuffer = modelConfig.config?.reasoningTokenBuffer ?? 0;
      this.config.apiKeyEnv =
        modelConfig.config?.apiKeyEnv || this.config.apiKeyEnv;
      const firstVariant = this.config.variants?.[0];
      this.config.apiDocUrl = firstVariant?.apiDocUrl || this.config.apiDocUrl;
    }

    if (!this.apiKey) {
      this.logger.warn('[MiniMaxAdapter] API密钥未配置');
      this.config.enabled = false;
    }
  }

  async healthCheck(): Promise<HealthStatus> {
    if (!this.config.enabled || !this.apiKey) return HealthStatus.UNHEALTHY;
    return HealthStatus.HEALTHY;
  }

  async process(request: UnifiedModelRequest): Promise<UnifiedModelResponse> {
    const startTime = Date.now();
    const modelId = request.modelId;

    // 超时下限：输出预算已提到 131072（实际请求 max_tokens = 业务值 + 24000 推理缓冲，
    // 可达 60000），按 MiniMax 约 100+ TPS 的出图速度，最坏生成时长约 10 分钟——
    // 调用方的默认 10 分钟超时会先于截断触发，把「输出被截断」变成「请求超时」。
    // 按 moonshot 适配器同类做法（流式下限 40 分钟）在厂商层抬到 20 分钟。
    const timeout = Math.max(request.options?.timeout || 180000, 1200000);

    try {
      const body = this.transformRequest(request);
      const baseUrl =
        this.variantBaseUrlMap.get(modelId) ||
        this.config.baseUrl ||
        'https://api.minimaxi.com/v1';

      this.logger.log(
        `[MiniMaxAdapter] 请求开始 model=${body.model}, max_tokens=${body.max_tokens}, timeout=${timeout}ms`,
      );

      const fetchStartTime = Date.now();
      const response = await this.fetchWithTimeout(
        `${baseUrl}/chat/completions`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${this.apiKey}`,
          },
          body: JSON.stringify(body),
          timeout,
        },
      );
      const fetchEndTime = Date.now();

      if (!response.ok) {
        await this.handleHttpError(response);
      }

      const rawData = await response.json();
      const parseEndTime = Date.now();

      const totalTime = Date.now() - startTime;
      const networkTime = fetchEndTime - fetchStartTime;
      const parseTime = parseEndTime - fetchEndTime;

      this.logger.log(
        `[MiniMaxAdapter] 请求完成 model=${body.model}, total=${totalTime}ms, network=${networkTime}ms, parse=${parseTime}ms, tokens=${rawData.usage?.total_tokens || 'unknown'}`,
      );

      return this.transformResponse(rawData, {
        modelId,
        processingTime: totalTime,
      });
    } catch (error) {
      const err = error as Error;
      this.logger.error(
        `[MiniMaxAdapter] 请求失败 model=${modelId}, elapsed=${Date.now() - startTime}ms, error=${sanitizeErrorMessage(err.message)}`,
      );
      if (err.name === 'AbortError') {
        throw new ModelTimeoutException(modelId, timeout);
      }
      if (error instanceof ModelException) throw error;
      throw new ModelException(
        `MiniMax调用失败: ${sanitizeErrorMessage(err.message)}`,
        'MINIMAX_ERROR',
        500,
        true,
      );
    }
  }

  /**
   * 流式生成（OpenAI 兼容 SSE，MiniMax 协议）
   *
   * 覆写基类实现的原因（2026-11-14 稳定版事故）：
   * 1. **可观测性**：基类 fetchStream 明确不记录流式响应体（api 日志 note:
   *    "stream request (response body not logged)"）→ 上游中途断流时，
   *    「断前吐了多少内容 / 最后一个事件是什么 / 距上一事件多久」全部无从查证。
   *    稳定版连续 3 次在 ~240s 被上游断开，日志里只有一句「未收到流结束标记」。
   *    本覆写记录流式统计（帧数 / 思考字数 / 正文字数 / 末事件类型与时刻 / 总时长），
   *    并把诊断信息写进断流错误与每 60s 的进度日志。
   * 2. **断流语义不变**：仍抛 UPSTREAM_STREAM_CUTOFF（可重试），
   *    由基类 streamProcessWithResume 带着已产出内容续写——不把半截正文当成功。
   *
   * 其它语义与基类保持一致：reasoning_content 与内嵌 <think> 两种思考形态都分流，
   * 空闲掐流沿用 UPSTREAM_SSE_IDLE_TIMEOUT_MS。
   */
  async *streamProcess(
    request: UnifiedModelRequest,
  ): AsyncGenerator<
    { type: 'reasoning' | 'content'; delta: string },
    StreamProcessResult,
    undefined
  > {
    const body = this.transformRequest({
      ...request,
      parameters: { ...request.parameters, stream: true },
    });
    const baseUrl =
      this.variantBaseUrlMap.get(request.modelId) ||
      this.config.baseUrl ||
      'https://api.minimaxi.com/v1';
    const url = `${baseUrl}/chat/completions`;
    // 流式与非流式**同口径**的超时下限（2026-11-21 复审）：
    // 非流式是 Math.max(..., 1200000)（20 分钟），流式却是 600000（10 分钟）⇒
    // 本轮 maxOutputTokens 提到 131072（实际可达 60000+）时，最坏生成 >10 分钟
    // ⇒ 流式**先被 abort** 而非先截断；AbortError 又不被任何分类覆盖
    // ⇒ 续写层拿不到已产出内容，只能从头重来（白烧一次全量推理）。
    const timeout = Math.max(request.options?.timeout || 600000, 1200000);

    this.logger.log(
      `[MiniMaxAdapter] 流式开始 model=${body.model}, max_tokens=${body.max_tokens}, reasoning_effort=${body.reasoning_effort ?? '未传(上游默认max)'}, timeout=${timeout}ms`,
    );

    const { response, done } = await this.fetchStream(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${this.getApiKey()}`,
      },
      body: JSON.stringify(body),
      timeout,
      abortSignal: request.options?.abortSignal,
    });
    if (!response.ok) {
      done();
      await this.handleHttpError(response);
    }

    const startedAt = Date.now();
    let lastLogAt = Date.now();
    // ===== 流式统计（只记字符数与事件类型，不记录正文内容）=====
    let frameCount = 0;
    let reasoningChars = 0;
    let contentChars = 0;
    let sawDone = false;
    let finishReason: string | undefined;
    let lastEventType = '(无事件)';
    let lastEventAt = startedAt;

    // 思考内嵌 <think> 的模型（M3 把思考塞在 content 里）→ 复用基类分流器
    const splitter = createThinkTagSplitter();
    const emitSplit = function* (
      events: Array<{ type: 'reasoning' | 'content'; delta: string }>,
    ): Generator<{ type: 'reasoning' | 'content'; delta: string }> {
      for (const ev of events) {
        if (ev.type === 'reasoning') reasoningChars += ev.delta.length;
        else contentChars += ev.delta.length;
        yield ev;
      }
    };

    // 空闲掐流：单次 read 超过阈值无任何数据 → 判定上游停滞（与基类同阈值）
    const idleRejectRef: { fn: (() => void) | null } = { fn: null };
    const idlePromise = new Promise<never>((_, reject) => {
      idleRejectRef.fn = () =>
        reject(
          new ModelException(
            `上游模型流停滞超过${UPSTREAM_SSE_IDLE_TIMEOUT_MS / 1000}秒（网络中断或服务端挂起），请重试`,
            'UPSTREAM_STREAM_STALL',
            504,
            true,
          ),
        );
    });
    idlePromise.catch(() => {});

    try {
      const reader = response.body?.getReader();
      if (!reader) {
        throw new ModelException(
          'MiniMax 未返回可读响应流',
          'MINIMAX_EMPTY_STREAM',
          502,
          true,
        );
      }
      const decoder = new TextDecoder('utf-8');
      let buffer = '';

      while (true) {
        const idleTimer = setTimeout(
          () => idleRejectRef.fn?.(),
          UPSTREAM_SSE_IDLE_TIMEOUT_MS,
        );
        let readResult: ReadableStreamReadResult<Uint8Array>;
        try {
          readResult = await Promise.race([reader.read(), idlePromise]);
        } finally {
          clearTimeout(idleTimer);
        }
        const { done: streamDone, value } = readResult!;
        if (streamDone) break;

        buffer += decoder.decode(value, { stream: true });
        const frames = buffer.split('\n\n');
        buffer = frames.pop() || '';

        for (const frame of frames) {
          for (const line of frame.split('\n')) {
            const trimmed = line.trim();
            if (!trimmed.startsWith('data:')) continue;
            const payload = trimmed.slice(5).trim();
            if (!payload) continue;
            if (payload === '[DONE]') {
              sawDone = true;
              lastEventType = '[DONE]';
              lastEventAt = Date.now();
              // [DONE] 路径同样要冲刷 think 标签分流器的尾部缓冲：
              // createThinkTagSplitter 把「半个标签」或 think 模式下不足 HOLD(7) 字的
              // 尾巴缓存在 held 里等下一片补齐；上游恰好结束在缓冲态 ⇒ 这段被**静默丢弃**
              // （正文尾部最多丢 7 字；思考尾部整段丢）⇒ 剧本 JSON 解析直接失败。
              // 基类 streamProcess 在循环结束后总是 flush 一次，本覆写与之不一致。
              yield* emitSplit(splitter.flush());
              this.logger.log(
                `[MiniMaxAdapter] 流式结束 model=${request.modelId} elapsed=${Math.round((Date.now() - startedAt) / 1000)}s frames=${frameCount} reasoning=${reasoningChars}字符 content=${contentChars}字符`,
              );
              return { finishReason };
            }
            let chunk: any;
            try {
              chunk = JSON.parse(payload);
            } catch {
              continue;
            }
            frameCount++;
            const choice = chunk?.choices?.[0];
            const delta = choice?.delta;
            const chunkFinish = choice?.finish_reason;
            if (typeof chunkFinish === 'string' && chunkFinish) {
              finishReason = chunkFinish;
              lastEventType = `finish_reason=${chunkFinish}`;
              lastEventAt = Date.now();
            }
            if (delta?.reasoning_content) {
              lastEventType = 'reasoning_content';
              lastEventAt = Date.now();
              const text = String(delta.reasoning_content);
              reasoningChars += text.length;
              yield { type: 'reasoning', delta: text };
            }
            if (delta?.content) {
              lastEventType = 'content';
              lastEventAt = Date.now();
              yield* emitSplit(splitter.push(String(delta.content)));
            }
          }
        }

        if (Date.now() - lastLogAt >= 60_000) {
          lastLogAt = Date.now();
          this.logger.log(
            `[MiniMaxAdapter] 流式进行中 model=${request.modelId} elapsed=${Math.round((Date.now() - startedAt) / 1000)}s frames=${frameCount} reasoning=${reasoningChars}字符 content=${contentChars}字符 末事件=${lastEventType}`,
          );
        }
      }

      yield* emitSplit(splitter.flush());

      // 上游关闭但未发结束标记：输出被截断（不当作成功）。
      // 错误信息带完整诊断，便于定位「断在哪、断前吐了多少」。
      if (!sawDone) {
        const idleSinceLast = ((Date.now() - lastEventAt) / 1000).toFixed(1);
        this.logger.error(
          `[MiniMaxAdapter] 上游断流 model=${request.modelId} elapsed=${Math.round((Date.now() - startedAt) / 1000)}s frames=${frameCount} reasoning=${reasoningChars}字符 content=${contentChars}字符 末事件=${lastEventType}(距今${idleSinceLast}s) finish_reason=${finishReason ?? '无'}`,
        );
        throw new ModelException(
          `上游连接中断（未收到流结束标记，输出已被截断）：已产出 思考${reasoningChars}字/正文${contentChars}字，` +
            `末事件=${lastEventType}（距今${idleSinceLast}s），共${frameCount}帧，总时长${Math.round((Date.now() - startedAt) / 1000)}s。请重试`,
          'UPSTREAM_STREAM_CUTOFF',
          502,
          true,
        );
      }

      this.logger.log(
        `[MiniMaxAdapter] 流式结束 model=${request.modelId} elapsed=${Math.round((Date.now() - startedAt) / 1000)}s frames=${frameCount} reasoning=${reasoningChars}字符 content=${contentChars}字符 finish_reason=${finishReason ?? '无'}`,
      );
      return { finishReason };
    } finally {
      done();
    }
  }

  transformRequest(request: UnifiedModelRequest): any {
    const input = this.parseInput(request.input);
    const modelId = request.modelId;
    const actualModel =
      modelId === 'minimax'
        ? this.config.variants?.[0]?.id || 'MiniMax-M3'
        : modelId;

    const messages: Array<{ role: string; content: string }> = [];
    if (request.systemPrompt) {
      messages.push({ role: 'system', content: request.systemPrompt });
    }
    if (input.messages) {
      for (const m of input.messages) {
        messages.push({ role: m.role, content: m.content });
      }
    } else if (input.text) {
      messages.push({ role: 'user', content: input.text });
    }

    const params = request.parameters || {};
    const processedParams: Record<string, any> = {};

    if (params.temperature !== undefined)
      processedParams.temperature = params.temperature;
    if (params.topP !== undefined) processedParams.top_p = params.topP;
    if (params.top_p !== undefined) processedParams.top_p = params.top_p;
    if (params.presence_penalty !== undefined)
      processedParams.presence_penalty = params.presence_penalty;
    if (params.frequency_penalty !== undefined)
      processedParams.frequency_penalty = params.frequency_penalty;

    let maxTokens = params.maxTokens ?? params.max_tokens;
    if (maxTokens !== undefined) {
      // 推理模型的 reasoning_content 计入 max_tokens 输出预算：
      // 额外追加推理预算，避免推理链耗尽预算导致正文为空。
      // 推理预算（config.reasoningTokenBuffer）与输出上限（variant.maxOutputTokens）
      // 均由 model.json 配置驱动，不在代码中硬编码
      if (this.reasoningModelSet.has(actualModel)) {
        maxTokens = maxTokens + this.reasoningTokenBuffer;
      }
      const maxOutputTokens = this.variantMaxOutputTokensMap.get(actualModel);
      if (maxOutputTokens !== undefined && maxTokens > maxOutputTokens) {
        this.logger.warn(
          `[MiniMaxAdapter] max_tokens ${maxTokens} exceeds limit ${maxOutputTokens} (model.json maxOutputTokens), capping`,
        );
        maxTokens = maxOutputTokens;
      }
      processedParams.max_tokens = maxTokens;
    }

    if (params.stream !== undefined) processedParams.stream = params.stream;
    // MiniMax M 系列思考深度调节（OpenAI 兼容协议为 reasoning_effort，
    // 档位 low/medium/high/xhigh/max，省略时上游默认 max）；仅推理模型透传。
    // 优先级：业务显式传参 > model.json 变体默认（variant.reasoningEffort）
    //
    // ⚠️ **流式不注入变体默认**（2026-11-21 复审）：变体默认是 'low'（保输出预算），
    // 而「深度思考」流式端点是用户**主动要看思考过程**的场景 ⇒ 无差别注入把思考
    // 深度从上游默认 max 降到 low，正好打在用户显式要思考的地方。
    // 与同仓 moonshot.adapter.ts 的既有口径一致（流式 params.stream=true 不注入，保持 max）。
    if (this.reasoningModelSet.has(actualModel)) {
      const explicit = params.reasoning_effort ?? params.reasoningEffort;
      const effort =
        explicit ??
        (params.stream
          ? undefined
          : this.variantReasoningEffortMap.get(actualModel));
      if (effort !== undefined) processedParams.reasoning_effort = effort;
    }
    if (params.responseFormat !== undefined)
      processedParams.response_format = params.responseFormat;
    if (params.response_format !== undefined)
      processedParams.response_format = params.response_format;

    return {
      model: actualModel,
      messages,
      ...processedParams,
    };
  }

  transformResponse(
    rawResponse: any,
    metadata?: { modelId: string; processingTime: number },
  ): UnifiedModelResponse {
    const choice = rawResponse.choices?.[0];
    const message = choice?.message || {};
    // MiniMax M3 等模型把思考内嵌在 content(<think>…</think> 包裹,直连实测),
    // 非流式路径在此剥离:已闭合的完整块删除;未闭合(输出被截断)时从 <think> 起全删
    let content: string = (message.content || '')
      .replace(/<think>[\s\S]*?<\/think>/g, '')
      .replace(/<think>[\s\S]*$/g, '')
      .trimStart();
    const reasoningContent = message.reasoning_content || '';
    const usage = rawResponse.usage;

    // 推理链耗尽输出预算时正文为空：打警告日志便于生产排查
    if (!content && (reasoningContent || message.content)) {
      this.logger.warn(
        `[MiniMaxAdapter] 正文为空（推理链耗尽 max_tokens 或 think 块剥离后无剩余？）model=${metadata?.modelId}, finish_reason=${choice?.finish_reason}, reasoning长度=${reasoningContent.length}`,
      );
    }

    const tokenInfo: any = usage
      ? {
          prompt: usage.prompt_tokens,
          completion: usage.completion_tokens,
          total: usage.total_tokens,
        }
      : undefined;

    return this.buildSuccessResponse(
      {
        content,
      },
      {
        modelId: metadata?.modelId || this.config.modelId,
        processingTime: metadata?.processingTime || 0,
        tokens: tokenInfo,
        rawResponse: rawResponse,
      },
    );
  }
}
