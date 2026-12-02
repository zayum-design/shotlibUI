/**
 * 剧本相关 API
 */
import type { Character, Scene, Prop, Era, RelationshipNetwork } from '@/shared/types/index';
import { buildUrl, apiRequest, loggedFetch, API_ENDPOINTS } from '@/shared/config/api';
import type { ApiResponse } from './types';
import { useWorkflowStore } from '../stores/workflowStore';
import { useProjectStore } from '@/shared/stores/projectStore';

/** 项目ID（异步队列模式随请求透传：后端入队后供刷新/关浏览器按项目反查任务找回） */
function getProjectId(): string | undefined {
  return (
    useWorkflowStore.getState().currentProjectId ??
    useProjectStore.getState().currentProjectId ??
    undefined
  );
}

// ============ 剧本生成 API ============

export interface GenerateScriptRequest {
  topic: string;
  model?: string;
  agentType?: string;  // 智能体类型
  skills?: string[];  // 技能列表
  subStyle?: string;   // 子风格ID（可选）
  artStyle?: string;   // 画风ID（可选）
  genre?: string;      // 剧本类型ID（可选）
  async?: boolean;     // 是否异步执行
  isEnding?: boolean;  // 是否为大结局
  creationMode?: string; // 创作模式（drama/story/mood）
}

export interface GenerateScriptResponse {
  script: string;
  summary?: string;
}

/**
 * POST /api/creator/script/generate
 * 根据话题生成剧本
 */
export async function generateScriptApi(
  topic: string,
  model: string = 'deepseek',
  agentType?: string,
  skills?: string[],
  preview?: boolean,
  subStyle?: string,
  artStyle?: string,
  async?: boolean,
  isEnding?: boolean,
  genre?: string,
  creationMode?: string,
): Promise<ApiResponse<GenerateScriptResponse>> {
  const url = buildUrl(API_ENDPOINTS.SCRIPT_GENERATE);

  return apiRequest<ApiResponse<GenerateScriptResponse>>(url, {
    method: 'POST',
    // 剧本生成耗时可超过默认 180s（不使用深度思考时无 SSE 保活），放宽到 10 分钟
    timeout: 10 * 60 * 1000,
    body: { topic, model, agentType, skills, preview, subStyle, artStyle, async, isEnding, genre, creationMode, projectId: getProjectId() },
  });
}

// ============ 流式生成剧本 API（深度思考模型专用，SSE） ============

/** SSE 事件：思考增量 / 正文增量 / 完成 / 失败 */
export type ScriptStreamEvent =
  | { type: 'reasoning'; delta: string }
  | { type: 'content'; delta: string }
  | { type: 'done'; script: string; summary: string }
  | { type: 'error'; message: string };

export interface ScriptStreamHandlers {
  onEvent: (ev: ScriptStreamEvent) => void;
  onDone?: () => void;
  onError?: (err: Error) => void;
  signal?: AbortSignal;
}

/**
 * POST /api/creator/script/generate-stream（SSE）
 * 深度思考模型流式生成剧本：思考过程（按铁律/梗概/背景/人物关系自检）逐事件下发，
 * 结束时下发拆分好的 script/summary
 */
export async function generateScriptStreamApi(
  body: GenerateScriptRequest,
  handlers: ScriptStreamHandlers,
): Promise<void> {
  try {
    // 流式响应：不消费 body 到日志，SSE 流交给 reader
    const res = await loggedFetch('/api/creator/script/generate-stream', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: handlers.signal,
      source: 'script-generate-stream',
      skipResponseBody: true,
      // SSE 长流：kimi-k3 大继承提示词深度思考实测可超 20 分钟，须大于后端 2400s 总上限
      timeout: 2700000,
    });
    await consumeSseStream(res, (ev) => handlers.onEvent(ev as ScriptStreamEvent), handlers.onDone);
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') {
      handlers.onDone?.();
      return;
    }
    handlers.onError?.(err instanceof Error ? err : new Error(String(err)));
  }
}

// ============ 流式校验/修改剧本 API（深度思考模型专用，SSE） ============

/** 校验/修改流事件：done 按 mode 携带报告或修改稿 */
export type ReviewStreamEvent =
  | { type: 'reasoning'; delta: string }
  | { type: 'content'; delta: string }
  | { type: 'done'; mode: 'review' | 'modify' | 'audience-review'; report?: string; script?: string; summary?: string; characterSuggestions?: CharacterRevisionSuggestions }
  | { type: 'error'; message: string };

/** 校验审阅引用的角色清单条目 */
export interface ReviewCharacterRef {
  name: string;
  age?: string | number;
  gender?: string;
  description?: string;
}

/** 校验审阅产出的角色清单修订建议 */
export interface CharacterRevisionSuggestions {
  missingCharacters: Array<{
    name: string;
    age?: string;
    gender?: string;
    stage?: string;
    description?: string;
    firstAppearance?: string;
  }>;
  renames: Array<{ from: string; to: string; reason?: string }>;
}

/**
 * POST /api/creator/script/review-stream（SSE）
 * 深度思考模型流式校验/修改剧本：思考过程（逐项核对铁律/梗概/背景/人物关系）逐事件下发
 */
export async function reviewScriptStreamApi(
  body: { script: string; summary?: string; mode: 'review' | 'modify' | 'audience-review'; requirement?: string; model?: string; creationMode?: string; audiences?: string[]; characters?: ReviewCharacterRef[] },
  handlers: { onEvent: (ev: ReviewStreamEvent) => void; onDone?: () => void; onError?: (err: Error) => void },
): Promise<void> {
  try {
    const res = await loggedFetch('/api/creator/script/review-stream', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      source: 'script-review-stream',
      skipResponseBody: true,
      // SSE 长流：kimi-k3 校验/修改长文思考可超 20 分钟，须大于后端 2400s 总上限
      timeout: 2700000,
    });
    await consumeSseStream(res, (ev) => handlers.onEvent(ev as ReviewStreamEvent), handlers.onDone);
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') {
      handlers.onDone?.();
      return;
    }
    handlers.onError?.(err instanceof Error ? err : new Error(String(err)));
  }
}

/** SSE 流消费（生成/校验/片段流式端点共用）：\n\n 分帧、data: 行解析、[DONE] 终止 */
export async function consumeSseStream(
  res: Response,
  onEvent: (ev: any) => void,
  onDone?: () => void,
): Promise<void> {
  if (!res.ok || !res.body) {
    throw new Error(`HTTP ${res.status} ${res.statusText}`);
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let sep: number;
    // SSE 帧以空行（\n\n）分隔
    while ((sep = buf.indexOf('\n\n')) >= 0) {
      const frame = buf.slice(0, sep);
      buf = buf.slice(sep + 2);
      const dataLine = frame.split('\n').find((l) => l.startsWith('data: '));
      if (!dataLine) continue;
      const payload = dataLine.slice(6);
      if (payload === '[DONE]') {
        onDone?.();
        return;
      }
      try {
        onEvent(JSON.parse(payload));
      } catch {
        // 忽略格式异常的帧
      }
    }
  }
  onDone?.();
}

// ============ 剧本校验/修改 API ============

export type ScriptReviewMode = 'review' | 'modify' | 'audience-review';

export interface ReviewScriptResponse {
  mode: ScriptReviewMode;
  /** mode=review / audience-review 时返回审阅报告 */
  report?: string;
  /** mode=modify 时返回修改后的完整剧本（已剥离梗概章节的正常形态） */
  script?: string;
  /** mode=modify 时返回同步修改后的故事梗概（提取不到时为原梗概） */
  summary?: string;
  /** mode=review 时返回角色清单修订建议（缺失角色/跨桶改名） */
  characterSuggestions?: CharacterRevisionSuggestions;
}

/**
 * POST /api/creator/script/review
 * mode=review：根据故事梗概对剧本进行合理性二次校验审阅
 * mode=modify：按修改要求对当前剧本进行修改
 * mode=audience-review：按目标受众构建观众 agent 以观众视角审阅（audiences 必填）
 */
export async function reviewScriptApi(
  script: string,
  summary: string,
  mode: ScriptReviewMode,
  requirement?: string,
  model: string = 'deepseek',
  async?: boolean,
  creationMode?: string,
  characters?: ReviewCharacterRef[],
  audiences?: string[],
): Promise<ApiResponse<ReviewScriptResponse>> {
  const url = buildUrl(API_ENDPOINTS.SCRIPT_REVIEW);

  return apiRequest<ApiResponse<ReviewScriptResponse>>(url, {
    method: 'POST',
    // 剧本审阅耗时可超过默认 180s（不使用深度思考时无 SSE 保活），放宽到 10 分钟
    timeout: 10 * 60 * 1000,
    body: { script, summary, mode, requirement, model, async, creationMode, characters, audiences, projectId: getProjectId() },
  });
}

// ============ 补充缺失角色 API ============

/** 待补充的缺失角色条目（来自校验审阅报告） */
export interface MissingCharacterInput {
  name: string;
  age?: string;
  gender?: string;
  stage?: string;
  description?: string;
  firstAppearance?: string;
}

/**
 * POST /api/creator/script/complete-characters
 * 按缺失清单基于剧本补全角色设定（name/gender/age/description/avatarPrompt/imagePrompt）
 */
export async function completeCharactersApi(
  script: string,
  missing: MissingCharacterInput[],
  model: string = 'deepseek',
): Promise<ApiResponse<{ characters: any[] }>> {
  const url = buildUrl('/api/creator/script/complete-characters');

  // 风格三要素（step1 选择，与解析/片段分解 body 同源读取）：后端解析为 styleGuide 注入补全提示词
  const styleState = useWorkflowStore.getState();

  return apiRequest<ApiResponse<{ characters: any[] }>>(url, {
    method: 'POST',
    body: {
      script,
      missing,
      model,
      agentType: styleState.agentType || undefined,
      subStyle: styleState.subStyle || undefined,
      artStyle: styleState.artStyle || undefined,
    },
    timeout: 10 * 60 * 1000,
  });
}

// ============ 资产提示词校验/修改 API ============

/** 资产提示词修改结果（仅包含需要修改的资产和字段） */
export interface AssetPromptChanges {
  characters: {
    name: string;
    imagePrompt?: string;
    avatarPrompt?: string;
    voicePrompt?: string;
  }[];
  scenes: { name: string; imagePrompt?: string }[];
}

export interface ReviewAssetsResponse {
  mode: ScriptReviewMode;
  /** mode=review 时返回审阅报告 */
  report?: string;
  /** mode=modify 时返回提示词修改结果 */
  changes?: AssetPromptChanges;
}

/** 扁平化的单条提示词修改项（勾选确认后提交应用） */
export interface AssetPromptChangeItem {
  assetType: 'character' | 'scene';
  /** 角色/场景名称（与分解产出名称匹配） */
  name: string;
  field: 'imagePrompt' | 'avatarPrompt' | 'voicePrompt';
  newValue: string;
}

/**
 * POST /api/creator/script/review-assets
 * mode=review：根据剧本对分解产出的角色/场景提示词进行合理性二次校验审阅
 * mode=modify：按修改要求修改角色/场景提示词
 */
export async function reviewAssetsApi(
  script: string,
  characters: unknown[],
  scenes: unknown[],
  mode: ScriptReviewMode,
  requirement?: string,
  model: string = 'deepseek',
  async?: boolean,
): Promise<ApiResponse<ReviewAssetsResponse>> {
  const url = buildUrl(API_ENDPOINTS.SCRIPT_REVIEW_ASSETS);

  return apiRequest<ApiResponse<ReviewAssetsResponse>>(url, {
    method: 'POST',
    // 资产提示词审阅耗时可超过默认 180s（不使用深度思考时无 SSE 保活），放宽到 10 分钟
    timeout: 10 * 60 * 1000,
    body: { script, characters, scenes, mode, requirement, model, async, projectId: getProjectId() },
  });
}

// ============ 单条提示词 AI 改写 API ============

/** 改写上下文（与剧本分解同源：剧本/故事背景/角色关系/资产设定/同资产其他提示词） */
export interface PromptRewriteContext {
  assetName?: string;
  assetDescription?: string;
  /** 角色性别（仅角色类） */
  assetGender?: string;
  /** 角色年龄（字符串化的数字或年龄段） */
  assetAge?: string;
  /** 附加属性行（场景类：地点/时间段/季节/天气，一行一条） */
  assetMeta?: string;
  /** 剧本正文（改写的剧情事实依据） */
  script?: string;
  /** 故事背景 era（分解产出） */
  era?: Record<string, unknown>;
  /** 与该角色相关的人物关系列表（仅角色类传入，已按角色过滤） */
  relationships?: Array<Record<string, unknown>>;
  /** 同一资产的其他提示词（如改全身提示词时传头像提示词，保证同角色外貌一致） */
  siblingPrompts?: Record<string, string>;
}

/**
 * 提示词字段类型：avatar=头像 fullbody=全身 voice=音色 scene=场景 prop=道具 global=故事全局
 * portrait=形象照 firstFrame=首帧 lastFrame=尾帧 firstLastFrameVideo=首尾帧视频 shot=分镜
 */
export type PromptRewriteKind =
  | 'avatar'
  | 'fullbody'
  | 'voice'
  | 'scene'
  | 'prop'
  | 'global'
  | 'portrait'
  | 'firstFrame'
  | 'lastFrame'
  | 'firstLastFrameVideo'
  | 'shot';

/**
 * POST /api/creator/script/rewrite-prompt
 * AI 改写单条提示词：按改写要求 + 分解同源上下文改写，返回改写后的提示词正文（纯文本）。
 * body 字段必须与后端 RewritePromptRequest DTO 逐一对应（全局开了 forbidNonWhitelisted，多传即 400）
 */
export async function rewritePromptApi(
  body: {
    kind: PromptRewriteKind;
    prompt: string;
    requirement: string;
    model?: string;
    agentType?: string;
    subStyle?: string;
    artStyle?: string;
    context?: PromptRewriteContext;
    /** 创作模式（story/mood 时才传）：分镜/首尾帧类字段的改写契约随模式分化 */
    creationMode?: string;
  },
): Promise<ApiResponse<{ prompt: string }>> {
  const url = buildUrl(API_ENDPOINTS.SCRIPT_REWRITE_PROMPT);

  return apiRequest<ApiResponse<{ prompt: string }>>(url, {
    method: 'POST',
    // 深度思考模型思考耗时可能远超默认 180s（非流式无 SSE 保活），放宽到 10 分钟（与审阅/修改链同口径）
    timeout: 10 * 60 * 1000,
    body,
  });
}

// ============ 片段提示词校验/修改 API ============

/** 片段提示词修改结果（仅包含需要修改的片段/分镜和字段） */
export interface EpisodePromptChanges {
  episodes: {
    id: string;
    videoPrompt?: string;
    firstFramePrompt?: string;
    lastFramePrompt?: string;
    firstLastFrameVideoPrompt?: string;
    shots?: { id: string; prompt?: string; referencePrompt?: string; [key: string]: unknown }[];
    /** 新增片段时输出（id 以 __new__ 前缀） */
    title?: string;
    description?: string;
    /** 删除片段标记 */
    deleted?: boolean;
  }[];
}

export interface ReviewEpisodesResponse {
  mode: ScriptReviewMode;
  /** mode=review 时返回审阅报告 */
  report?: string;
  /** mode=modify 时返回提示词修改结果 */
  changes?: EpisodePromptChanges;
}

/** 扁平化的单条片段提示词修改项（勾选确认后提交应用） */
export interface EpisodePromptChangeItem {
  episodeId: string;
  /** 分镜修改时带分镜 id，片段级字段修改时为空 */
  shotId?: string;
  /** 修改动作：字段修改（默认）/ 新增片段 / 删除片段 */
  action?: 'update' | 'add' | 'delete';
  /** action=add 时的新片段完整数据 */
  episodeData?: Record<string, unknown>;
  field:
    | 'videoPrompt'
    | 'firstFramePrompt'
    | 'lastFramePrompt'
    | 'firstLastFrameVideoPrompt'
    | 'prompt'
    | 'referencePrompt';
  newValue: string;
}

/**
 * POST /api/creator/script/review-episodes
 * mode=review：根据剧本对片段/分镜提示词进行合理性二次校验审阅
 * mode=modify：按修改要求修改片段/分镜提示词
 */
export async function reviewEpisodesApi(
  script: string,
  episodes: unknown[],
  characters: unknown[],
  mode: ScriptReviewMode,
  requirement?: string,
  model: string = 'deepseek',
  async?: boolean,
  creationMode?: string,
): Promise<ApiResponse<ReviewEpisodesResponse>> {
  const url = buildUrl(API_ENDPOINTS.SCRIPT_REVIEW_EPISODES);

  return apiRequest<ApiResponse<ReviewEpisodesResponse>>(url, {
    method: 'POST',
    // 片段提示词审阅耗时可超过默认 180s（不使用深度思考时无 SSE 保活），放宽到 10 分钟
    timeout: 10 * 60 * 1000,
    // creationMode：创作模式（drama/story/mood）→ 后端把该模式的片段分解结构规则
    // 注入校验/修改提示词，审阅时按它核对分镜秒数分配与节奏；缺省不传（行为不变）
    body: { script, episodes, characters, mode, requirement, model, async, projectId: getProjectId(), creationMode },
  });
}

// ============ 流式校验/修改片段提示词 API（深度思考模型专用，SSE） ============

/** 片段提示词校验/修改流事件：思考增量 / 正文增量 / 完成 / 失败（truncated=输出截断经修复的部分结果标记） */
export type ReviewEpisodesStreamEvent =
  | { type: 'reasoning'; delta: string }
  | { type: 'content'; delta: string }
  | { type: 'done'; mode: 'review' | 'modify'; report?: string; changes?: EpisodePromptChanges; truncated?: boolean; repairStrategy?: string }
  | { type: 'error'; message: string };

/**
 * POST /api/creator/script/review-episodes-stream（SSE）
 * 深度思考模型流式校验/修改片段提示词：思考过程逐事件下发，
 * 结束时下发结果（review 返回报告 report，modify 返回提示词修改 changes）
 */
export async function reviewEpisodesStreamApi(
  body: { script: string; episodes: unknown[]; characters?: unknown[]; mode: 'review' | 'modify'; requirement?: string; model?: string; creationMode?: string },
  handlers: { onEvent: (ev: ReviewEpisodesStreamEvent) => void; onDone?: () => void; onError?: (err: Error) => void },
): Promise<void> {
  try {
    const res = await loggedFetch('/api/creator/script/review-episodes-stream', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      source: 'script-review-episodes-stream',
      skipResponseBody: true,
      // SSE 长流：kimi-k3 片段校验/修改的思考可超 20 分钟，须大于后端 2400s 总上限
      timeout: 2700000,
    });
    await consumeSseStream(res, (ev) => handlers.onEvent(ev as ReviewEpisodesStreamEvent), handlers.onDone);
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') {
      handlers.onDone?.();
      return;
    }
    handlers.onError?.(err instanceof Error ? err : new Error(String(err)));
  }
}

// ============ 热门剧本 API ============

export interface HotScriptItem {
  title: string;
  content: string;
  clicks: number;
}

export interface GetHotScriptsResponse {
  items: HotScriptItem[];
}

/**
 * GET /api/creator/script/hot
 * 获取热门剧本列表
 */
export async function getHotScriptsApi(subStyle?: string): Promise<ApiResponse<GetHotScriptsResponse>> {
  const url = buildUrl(API_ENDPOINTS.HOT_SCRIPTS, subStyle ? { subStyle } : undefined);

  return apiRequest<ApiResponse<GetHotScriptsResponse>>(url);
}

// ============ 电影风格 (智能体类型) API ============

export interface AgentTypeItem {
  id: string;
  name: string;
  icon: string;
  description: string;
  promptHint: string;
}

export interface GetAgentTypesResponse {
  items: AgentTypeItem[];
  /** 画风素材子分类（头像/形象照多视图/场景/道具）及其独立系统提示词 */
  artStyleCategories?: Array<{
    id: string;
    name: string;
    description: string;
    focus: string[];
    systemPrompt: string;
  }>;
}

/**
 * GET /api/creator/script/agent-types
 * 获取电影风格列表
 */
export async function getAgentTypesApi(): Promise<ApiResponse<GetAgentTypesResponse>> {
  const url = buildUrl(API_ENDPOINTS.AGENT_TYPES);

  return apiRequest<ApiResponse<GetAgentTypesResponse>>(url);
}

/**
 * GET /api/creator/script/art-style-hints
 *
 * 按素材子分类派生画风的系统提示词（4 组互不干扰的独立提示词）：
 * - avatar   头像：画风相关的头饰、耳饰、帽冠
 * - portrait 形象照多视图：符合年代的服饰、鞋履、手上的饰物
 * - scene    场景：符合年代的建筑、室内装饰、家具
 * - prop     道具：符合年代的产物
 *
 * 派生逻辑单源在后端（前端与 pilot-auto-run skill 共用此端点），
 * 前端不再自行拼装，避免两端各写一份规则而漂移。
 */


/**
 * 获取画风的分素材提示词（2026-11-27 架构）：6 份素材 md（avatar/views/portrait/scene/prop/video）
 * 的正向与负向内容。前端用于：视频画风描述默认值加载、提示词预览按层高亮、融合按钮的画风来源。
 */
export async function fetchArtStylePromptsApi(
  artStyle: string,
): Promise<ApiResponse<{ artStyle: string; assets: Record<string, { positive: string; negative: string }> }>> {
  // 2026-11-27 二次核查修复：改用 apiRequest（带 Authorization 头）——
  // 裸 fetch 只带 cookie 无鉴权头，member-jwt.guard 下 401 ⇒ assets 为空 ⇒「缺少画风要求」误报
  const url =
    `${buildUrl(API_ENDPOINTS.ART_STYLE_PROMPTS)}` +
    `?artStyle=${encodeURIComponent(artStyle)}`;
  return apiRequest(url);
}

// ============ 剧本类型 API ============

export interface GenreItem {
  id: string;
  name: string;
  icon: string;
  description: string;
}

export interface GetGenresResponse {
  items: GenreItem[];
}

/**
 * 给 GET 请求追加可选的创作模式 query（三模式预设隔离，2026-11-29）。
 * 只透传三种合法模式；缺省/未知值不追加 ⇒ 后端按 drama 处理（与未升级的后端兼容）。
 */
function appendCreationMode(baseUrl: string, creationMode?: string): string {
  if (creationMode !== 'story' && creationMode !== 'mood') return baseUrl;
  const separator = baseUrl.includes('?') ? '&' : '?';
  return `${baseUrl}${separator}creationMode=${encodeURIComponent(creationMode)}`;
}

/**
 * GET /api/creator/script/genres
 * 获取剧本类型列表
 * @param creationMode 创作模式（drama/story/mood）：三模式题材库完全隔离（2026-11-29）——
 *   story→电影题材库、mood→氛围题材库；不传=drama（付费短剧 23 个题材），与后端缺省一致
 */
export async function getGenresApi(creationMode?: string): Promise<ApiResponse<GetGenresResponse>> {
  const url = appendCreationMode(buildUrl(API_ENDPOINTS.SCRIPT_GENRES), creationMode);

  return apiRequest<ApiResponse<GetGenresResponse>>(url);
}

// ============ AI 技能 API ============

export interface SkillItem {
  id: string;
  name: string;
  icon: string;
  description: string;
}

export interface GetSkillsResponse {
  items: SkillItem[];
}

/**
 * GET /api/creator/script/skills
 * 获取 AI 技能列表
 */
export async function getSkillsApi(): Promise<ApiResponse<GetSkillsResponse>> {
  const url = buildUrl(API_ENDPOINTS.SKILLS);

  return apiRequest<ApiResponse<GetSkillsResponse>>(url);
}

// ============ 剧本解析 API ============

export interface ParseScriptRequest {
  script: string;
  model?: string;
  /** 前面分集角色清单（name+age 年龄基线）：续集解析时后端据此判定同名角色跨年龄桶拆分命名 */
  previousCharacters?: Array<{ name: string; age?: string }>;
  /** 风格三要素（step1 选择）：后端解析为视觉风格契约 styleGuide 注入剧本解析提示词，
   *  使产出的角色 avatarPrompt/imagePrompt/形象照 prompt 与全片风格一致 */
  agentType?: string;
  subStyle?: string;
  artStyle?: string;
  /** 创作模式（项目级，step1 选择）：后端注入剧集结构叠加层，决定分集纲要的形态 */
  creationMode?: string;
  /** 剧本类型 id（项目级，step1 选择）：后端注入题材指引块（爽点/必备元素/节奏悬念/禁忌） */
  genre?: string;
}

export interface ParseScriptResponse {
  characters: Character[];
  scenes: Scene[];
  props?: Prop[]; // 剧本中的关键道具（旧模板/旧数据缺失时为空，可选用）
  era: Era;
  relationshipNetwork?: RelationshipNetwork; // 人物关系网（可选）
}

/**
 * POST /api/creator/script/parse
 * 从剧本解析角色、场景、道具和故事背景
 */
export async function parseScriptApi(
  script: string,
  model: string = 'deepseek',
  preview?: boolean,
  async?: boolean,
  previousCharacters?: Array<{ name: string; age?: string }>,
): Promise<ApiResponse<ParseScriptResponse>> {
  const url = buildUrl(API_ENDPOINTS.SCRIPT_PARSE);

  // 风格三要素（step1 选择，与片段分解 body 同源读取）：后端解析为 styleGuide 注入解析提示词
  const styleState = useWorkflowStore.getState();

  return apiRequest<ApiResponse<ParseScriptResponse>>(url, {
    method: 'POST',
    // 剧本解析耗时可超过默认 180s（不使用深度思考时无 SSE 保活），放宽到 10 分钟
    timeout: 10 * 60 * 1000,
    body: {
      script,
      model,
      preview,
      async,
      previousCharacters,
      agentType: styleState.agentType || undefined,
      subStyle: styleState.subStyle || undefined,
      artStyle: styleState.artStyle || undefined,
      // 创作模式 + 剧本类型（项目级，step1 选择）：后端注入解析提示词的
      // 剧集结构叠加层与题材指引块（与片段分解同源口径）
      creationMode: styleState.creationMode || undefined,
      genre: styleState.genre || undefined,
      projectId: getProjectId(),
    },
  });
}

// ============ 流式解析剧本 API（深度思考模型专用，SSE） ============

/** 解析流事件：思考增量 / 正文增量 / 完成 / 失败 */
export type ParseScriptStreamEvent =
  | { type: 'reasoning'; delta: string }
  | { type: 'content'; delta: string }
  | { type: 'done'; data: ParseScriptResponse }
  | { type: 'error'; message: string };

export interface ParseScriptStreamHandlers {
  onEvent: (ev: ParseScriptStreamEvent) => void;
  onDone?: () => void;
  onError?: (err: Error) => void;
  signal?: AbortSignal;
}

/**
 * POST /api/creator/script/parse-stream（SSE）
 * 深度思考模型流式解析剧本：思考过程（角色/场景/道具/故事背景/人物关系逐项自检）逐事件下发，
 * 结束时下发解析好的 { characters, scenes, props, era, relationshipNetwork, episodeOutlines }
 */
export async function parseScriptStreamApi(
  body: ParseScriptRequest,
  handlers: ParseScriptStreamHandlers,
): Promise<void> {
  try {
    const res = await loggedFetch('/api/creator/script/parse-stream', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: handlers.signal,
      source: 'script-parse-stream',
      skipResponseBody: true,
      // SSE 长流：kimi-k3 深度思考解析可超 20 分钟，缺省 180s 会掐流，须大于后端 2400s 总上限
      timeout: 2700000,
    });
    await consumeSseStream(res, (ev) => handlers.onEvent(ev as ParseScriptStreamEvent), handlers.onDone);
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') {
      handlers.onDone?.();
      return;
    }
    handlers.onError?.(err instanceof Error ? err : new Error(String(err)));
  }
}

// ============ 异步任务查询 API ============

export interface ScriptJobStatusResponse {
  jobId: string | number;
  state: string;
  result?: {
    success: boolean;
    data: { script: string; summary?: string };
    duration: number;
  };
  failedReason?: string;
  attemptsMade: number;
  timestamp: number;
  processedOn?: number;
  finishedOn?: number;
}

/**
 * GET /api/creator/script/job/:id
 * 查询剧本生成异步任务状态
 */
export async function getScriptJobStatusApi(
  jobId: string | number,
): Promise<ApiResponse<ScriptJobStatusResponse>> {
  const url = buildUrl(`/api/creator/script/job/${jobId}`);
  return apiRequest<ApiResponse<ScriptJobStatusResponse>>(url);
}

// ============ 分集发展方向 API ============

export interface DevelopmentDirection {
  id: string;
  name: string;
  isEnding: boolean;
}

export interface DevelopmentCategory {
  id: string;
  name: string;
  directions: DevelopmentDirection[];
}

export interface GetDevelopmentDirectionsResponse {
  version: string;
  categories: DevelopmentCategory[];
}

/**
 * GET /api/creator/script/development-directions
 * 获取分集发展方向预设
 * @param creationMode 创作模式（drama/story/mood）：方向预设按模式隔离（2026-11-29）；不传=drama
 */
export async function getDevelopmentDirectionsApi(
  creationMode?: string,
): Promise<ApiResponse<GetDevelopmentDirectionsResponse>> {
  const url = appendCreationMode(buildUrl(API_ENDPOINTS.DEVELOPMENT_DIRECTIONS), creationMode);
  return apiRequest<ApiResponse<GetDevelopmentDirectionsResponse>>(url);
}


/**
 * 融合画风要求到提示词（2026-11-27 三层架构「融入画风」按钮）：
 * 后端用文本模型把画风要求融入当前提示词（事实描述原样保留，画风要点落在对象上）。
 * 后端不做存储——前端弹窗对比后由创作者确认写回（可撤销）。
 */
export async function fuseStyleApi(
  prompt: string,
  stylePrompt: string,
  artStyle?: string,
  model?: string,
): Promise<ApiResponse<{ fused: string }>> {
  // 同上：apiRequest 统一鉴权（Authorization 头）
  const url = buildUrl(API_ENDPOINTS.FUSE_STYLE);
  return apiRequest(url, {
    method: 'POST',
    body: { prompt, stylePrompt, artStyle, model },
  });
}
