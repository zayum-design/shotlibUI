/**
 * 剧本类 API（步骤 1-4：选项 / 剧本生成 / 校验修改 / 剧本分解）
 *
 * 端点与请求体字段严格按契约文档
 * .claude/skills/drama-autopilot-dev/references/api-contract.md §1/§2/§3。
 * 类型字段名对照 creator 的 scriptApi.ts（GenerateScriptRequest / ParseScriptRequest 等），
 * 但 pilot 统一为「body 对象入参」（creator 是位置参数长签名）。
 */

import { apiRequest, buildUrl } from './client';
import type { ApiResponse, Character, Era, Prop, RelationshipNetwork, Scene } from '../contracts/types';

// ============ 选项类（§1）============

/** 剧本类型条目（来源：scriptApi.ts 的 GenreItem） */
export interface GenreItem {
  id: string;
  name: string;
  icon: string;
  description: string;
}

/** 子风格/画风选项（后端 agent-types.json 实际下发形态：对象数组；creator 类型未声明但运行时如此） */
export interface StyleOptionItem {
  id?: string;
  name: string;
  promptHint?: string;
  description?: string;
}

/** 电影风格（智能体类型）条目（来源：scriptApi.ts 的 AgentTypeItem；
 * subStyles/artStyles 按运行时实际结构补充为对象数组） */
export interface AgentTypeItem {
  id: string;
  name: string;
  icon: string;
  description: string;
  promptHint: string;
  subStyles?: StyleOptionItem[];
  artStyles?: StyleOptionItem[];
}

/** AI 技能条目（来源：scriptApi.ts 的 SkillItem） */
export interface SkillItem {
  id: string;
  name: string;
  icon: string;
  description: string;
}

/**
 * GET /api/creator/script/genres
 * 获取剧本类型列表（默认选第一项）
 */
export async function getGenresApi(): Promise<ApiResponse<{ items: GenreItem[] }>> {
  console.log('[pilot-api] GET /api/creator/script/genres');
  return apiRequest<{ items: GenreItem[] }>(buildUrl('/api/creator/script/genres'), {
    method: 'GET',
  });
}

/**
 * GET /api/creator/script/agent-types
 * 获取电影风格列表（默认 realism）
 */
export async function getAgentTypesApi(): Promise<ApiResponse<{ items: AgentTypeItem[] }>> {
  console.log('[pilot-api] GET /api/creator/script/agent-types');
  return apiRequest<{ items: AgentTypeItem[] }>(buildUrl('/api/creator/script/agent-types'), {
    method: 'GET',
  });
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
 * 派生逻辑单源在后端（pilot 与 creator 共用此端点，避免两端各写一份拼装规则而漂移）。
 */
export async function getArtStyleHintsApi(
  agentType: string,
  artStyle: string,
): Promise<ApiResponse<Record<string, string>>> {
  console.log(
    `[pilot-api] GET /api/creator/script/art-style-hints - agentType: ${agentType}, artStyle: ${artStyle}`,
  );
  return apiRequest<Record<string, string>>(
    buildUrl('/api/creator/script/art-style-hints', { agentType, artStyle }),
    { method: 'GET' },
  );
}

/**
 * GET /api/creator/script/skills
 * 获取 AI 技能列表（默认 ['character','scene','dialogue','plot']）
 */
export async function getSkillsApi(): Promise<ApiResponse<{ items: SkillItem[] }>> {
  console.log('[pilot-api] GET /api/creator/script/skills');
  return apiRequest<{ items: SkillItem[] }>(buildUrl('/api/creator/script/skills'), {
    method: 'GET',
  });
}

// ============ 剧本生成（§2）============

/** 剧本生成请求体（字段按契约文档 §2；来源对照 scriptApi.ts 的 GenerateScriptRequest） */
export interface GenerateScriptBody {
  topic: string; // 话题（必填）
  model?: string;
  agentType?: string; // 智能体类型
  skills?: string[]; // 技能列表
  subStyle?: string; // 子风格ID
  artStyle?: string; // 画风ID
  genre?: string; // 剧本类型ID
  creationMode?: string; // 创作模式（drama/story/mood）
  isEnding?: boolean; // 是否为大结局
  projectId?: string;
  async?: boolean;
  preview?: boolean;
}

/** 剧本生成响应 data（同步/async 成功同结构；async 经 job result.data） */
export interface GenerateScriptData {
  script: string;
  summary?: string;
}

/**
 * POST /api/creator/script/generate
 * 根据话题生成剧本（async 恒传 true：入队即返 jobId）
 * 剧本生成耗时可超过默认 180s，放宽到 10 分钟（与 creator 一致）
 */
export async function generateScriptApi(
  body: GenerateScriptBody,
): Promise<ApiResponse<GenerateScriptData | { jobId: string; status: string }>> {
  console.log('[pilot-api] POST /api/creator/script/generate topic:', body.topic, 'model:', body.model);
  return apiRequest<GenerateScriptData | { jobId: string; status: string }>(
    buildUrl('/api/creator/script/generate'),
    {
      method: 'POST',
      body: { ...body, async: true },
      timeoutMs: 10 * 60 * 1000,
    },
  );
}

// ============ 剧本校验/修改（§2）============

export type ScriptReviewMode = 'review' | 'modify' | 'audience-review';

/** 剧本审阅请求体（字段按契约文档 §2） */
export interface ReviewScriptBody {
  mode: ScriptReviewMode;
  script: string; // 必填
  summary?: string;
  /** modify 必填：修改要求 */
  requirement?: string;
  /** review 时传入的角色清单（缺失角色/跨桶改名参考） */
  characters?: Array<{ id?: string; name?: string; age?: string | number }>;
  /** audience-review 必填：目标受众 */
  audiences?: string[];
  creationMode?: string;
  model?: string;
  projectId?: string;
  async?: boolean;
}

/** 剧本审阅响应 data：review/audience-review 出报告，modify 出新剧本 */
export interface ReviewScriptData {
  mode: ScriptReviewMode;
  /** mode=review / audience-review 时返回审阅报告 */
  report?: string;
  /** mode=modify 时返回修改后的完整剧本 */
  script?: string;
  /** mode=modify 时返回同步修改后的故事梗概 */
  summary?: string;
  /** mode=review 时返回角色清单修订建议（缺失角色/跨桶改名），结构以后端实际返回为准 */
  characterSuggestions?: unknown;
}

/**
 * POST /api/creator/script/review
 * mode=review：合理性二次校验审阅；mode=modify：按修改要求改剧本；mode=audience-review：观众视角审阅
 */
export async function reviewScriptApi(
  body: ReviewScriptBody,
): Promise<ApiResponse<ReviewScriptData>> {
  console.log('[pilot-api] POST /api/creator/script/review mode:', body.mode, 'model:', body.model);
  return apiRequest<ReviewScriptData>(buildUrl('/api/creator/script/review'), {
    method: 'POST',
    body,
    timeoutMs: 10 * 60 * 1000,
  });
}

// ============ 剧本分解（§3）============

/** 剧本分解请求体（字段按契约文档 §3；来源对照 scriptApi.ts 的 ParseScriptRequest） */
export interface ParseScriptBody {
  script: string; // 必填
  model?: string;
  /** 前面分集角色清单（name+age 年龄基线）：续集解析时后端据此判定同名角色跨年龄桶拆分命名 */
  previousCharacters?: Array<{ name: string; age?: string }>;
  /** 风格三要素（step1 选择）：后端解析为视觉风格契约 styleGuide 注入解析提示词 */
  agentType?: string;
  subStyle?: string;
  artStyle?: string;
  /** 创作模式（项目级）：后端注入剧集结构叠加层，决定分集纲要的形态 */
  creationMode?: string;
  /** 剧本类型 id（项目级）：后端注入题材指引块 */
  genre?: string;
  projectId?: string;
  async?: boolean;
  preview?: boolean;
}

/** 剧本分解响应 data（episodeOutlines 按契约文档 §3 补充，creator ParseScriptResponse 未声明） */
export interface ParseScriptData {
  characters: Character[];
  scenes: Scene[];
  props?: Prop[]; // 剧本中的关键道具（旧模板/旧数据缺失时为空）
  era: Era;
  relationshipNetwork?: RelationshipNetwork; // 人物关系网（可选）
  /** 分集大纲（第2集+续集分解用，可选） */
  episodeOutlines?: unknown[];
}

/**
 * POST /api/creator/script/parse
 * 从剧本解析角色、场景、道具、故事背景与关系网（async 恒传 true）
 * 解析耗时可超过默认 180s，放宽到 10 分钟（与 creator 一致）
 */
export async function parseScriptApi(
  body: ParseScriptBody,
): Promise<ApiResponse<ParseScriptData | { jobId: string; status: string }>> {
  console.log('[pilot-api] POST /api/creator/script/parse model:', body.model, 'scriptLen:', body.script?.length);
  return apiRequest<ParseScriptData | { jobId: string; status: string }>(
    buildUrl('/api/creator/script/parse'),
    {
      method: 'POST',
      body: { ...body, async: true },
      timeoutMs: 10 * 60 * 1000,
    },
  );
}
