import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, In } from 'typeorm';
import { createHash } from 'crypto';
import { MinimaxH3PromptCacheEntity } from './entities/minimaxh3-prompt-cache.entity';
import { ModelConfigService } from '../model-config.service';
import { ModelSDKService } from '@/shared/ai/application/model-sdk.service';
import { VideoProcessingService } from '@/shared/processing/video/video-processing.service';
import { loadWorkflowTemplate } from './comfyui-shared';
import {
  getMemberEnvValue,
  hasMemberEnvContext,
} from '@/shared/member-env/member-env.context';
import { ModelException } from '@/shared/ai/domain/exceptions/model.exception';
import {
  inspectH3OutputQuality,
  normalizeAndCheckH3Audio,
} from './h3-output-quality';
import {
  H3_MAX_REF_AUDIOS,
  normalizeAudioReferenceTags,
} from './h3-audio-refs';
import {
  buildH3SkillSystemPrompt,
  validateH3SkillOutput,
  normalizeSkillVideoTags,
  VOICE_TIMBRE_OVERLAY_FILE,
  H3SkillMode,
} from './h3-skill/prompt-builder';
import {
  fetchImageAsset,
  putOpenH3Asset,
  postOpenH3Brief,
  extractOpenH3IrText,
  extractOpenH3Dialogue,
  extractGroundedSpeech,
  extractOpenH3AssetNotes,
  extractOpenH3BriefMeta,
  extractOpenH3ShotCount,
  extractOpenH3CharacterPictures,
  extractOpenH3CharacterPictureRoles,
  enrichOpenH3DialogueSpeakers,
  rescueOpenH3RejectedWritten,
  resolveOpenH3AssetRole,
  fetchOpenH3Capabilities,
  renumberPictureTags,
  findUnreferencedPictures,
} from './openh3/openh3-client';
import {
  buildOpenH3DirectMessages,
  toOpenAIMessages,
  inspectOpenH3DirectOutput,
  postOpenH3DirectWrite,
  isOpenH3UpstreamPayloadRejected,
} from './openh3/openh3-direct';
import {
  fetchAndInlineOpenH3Images,
  probeOpenH3Images,
  estimateOpenH3RequestBudget,
  type OpenH3InlineImagePayload,
} from './openh3/openh3-image-inline';

/**
 * MiniMax H3 Context-IR 提示词优化(后端本地化处理,厂商隔离)
 *
 * 把 ComfyUI 自定义节点 MiniMaxH3ContextIR(comfyui-nodes/shotlib-h3-context-ir)的功能
 * 搬进厂商层:comfyui-video.adapter submit() 提交前调用 resolveForSubmit() 在本地完成优化,
 * 结果存 minimaxh3_prompt_cache 专用表(一行一片段,ir_processed 标志 + 提示词快照):
 * - 命中(已优化且快照/时长/画幅/参考媒体签名一致、后端一致、模型**同族**) → 直接复用,
 *   不占用 ComfyUI 工作流与 GPU 排队(2026-11-07 起模型维度按「IR 输入族」判,不再按精确变体 id:
 *   同族变体 IR 输入逐字节相同,换变体不再重跑一次付费 IR)
 * - 未命中 → 按 resolveIrBackend() 路由到对应后端优化 → 写表;片段提示词修改(reset 端点或快照
 *   不一致)→ 重新优化
 *
 * 双后端(2026-10-26,env MINIMAXH3_IR_BACKEND 切换,默认 official):
 * - official: 调 MiniMax 云端 API(协议与 Python 节点一致):
 *     POST {MINIMAX_API_BASE||https://api.minimax.cn}/v2/h3_context_ir  → { task_id }
 *     GET  {base}/v2/query/video_generation/{task_id}  3s × 200 轮询
 *     succeeded → task.content.prompt;failed/cancelled/超时 → 自动重试(默认 3 次,
 *     退避 5s/15s,429/5xx/任务 failed 可重试,其余 4xx 直接失败),仍失败为硬失败不回退原文。
 * - skill: 不调 MiniMax 云端,用本地文本大模型(env MINIMAXH3_IR_SKILL_MODEL,如 kimi-k3)
 *   按 MiniMax 官方开源 h3-prompt-writing skill(本地化于 h3-skill/)把提示词改写为
 *   H3 推荐结构(三核心字段 / FL2V 对齐指令行 / Ref2VA 六段)。改写输出经必备字段校验,
 *   校验失败按可重试错误进重试循环;终态失败同为硬失败不回退原文。
 * 两种后端共用:IR 任务流程(预热/专用表/单飞/重试/中止联动/状态查询)、缓存口径与
 * 失效语义。official 专属:云端并发闸门(429 治理)、task_id 续查(pending_task_id)。
 * 表行带 ir_backend 列,切换后端后旧行自动整体失效一次(防跨后端脏复用)。
 * 过渡期例外(2026-10-29 修订,v2):official 产物(ir_processed=true)无条件直接复用——
 * 跳过全部快照/变体/时长/画幅/参考签名对比,直接用 official 提示词生成视频、不回跑
 * IR、不覆盖表行;两处「后端一致」校验已暂时注释。
 *
 * 第三后端 openh3(2026-10-28,env MINIMAXH3_IR_BACKEND=openh3 + MINIMAXH3_IR_OPENH3_URL):
 * 调自有 5090 上的 OpenH3-IR sidecar(ruashots/open-h3-ir,Apache 2.0,协议封装于
 * openh3/openh3-client.ts,部署手册 openh3/README.md)。官方云端 IR 按输入素材计费
 * (账单实测一条 r2v 片段 ¥5-7,批量不可承受),openh3 用本地 VL 模型真读参考图并产出
 * 经 100+ 条命名规则校验的 Context-IR brief(帧网格对齐/台词逐字锁定),每条边际成本
 * ≈¥0.02-0.05。参考图经 PUT /v1/assets/{sha256} 内容寻址上传(进程内去重),r2v 单张
 * 上传失败跳过并重编号 <Picture N>(与适配器取料失败同语义),fl2v 首尾帧失败即重试。
 * 重试/中止/预热/缓存与 official/skill 完全共用;不占云端闸门、无 pending_task_id
 * (同 skill)。official/skill 行为零变化。
 *
 * 启用策略(2026-10-21 写死):ComfyUI 的 minimax H3 **必须 IR**,不再设 env 总开关——
 * 判定只看 isH3IrModel 的三要素(MINIMAX_API_KEY 已配置 + comfyui provider 变体 +
 * supports.context_ir === true),三要素齐即优化,缺一即跳过(如 key 缺失只能直出)。
 * 曾经的 MINIMAXH3_IR_ENABLED env 开关已移除:dev/prod 配置漂移曾把 dev 环境 IR 静默关闭
 * (表现为「提示词直接提交」),写死后该故障类彻底消除。
 *
 * IR 入参提示词必须与 adapter 最终提交完全一致:
 * videoPrompt → appendVideoPromptDirectives(反AI后缀,指纹防重幂等) → r2v 标签转换(幂等)。
 * adapter 与预热端点都经同一 assembleMinimaxH3IrInputs,快照必然一致。
 */

/** direct 输出校验错误:仅用于厂商层错误传播与日志,公共层只读 details.unrecoverable */
const OPENH3_DIRECT_OUTPUT_VALIDATION_FAILED = 'OPENH3_DIRECT_OUTPUT_VALIDATION_FAILED';
/**
 * 参考图不可达(2026-11-20):平台侧下载参考图失败(托管 ComfyUI 实例被回收 → URL 死链)。
 * 与 OPENH3_DIRECT_OUTPUT_VALIDATION_FAILED 同款传播口径:厂商层错误码只在厂商层识别,
 * 公共层只读 details.unrecoverable。
 */
const OPENH3_REFERENCE_IMAGE_UNAVAILABLE = 'OPENH3_REFERENCE_IMAGE_UNAVAILABLE';
/**
 * 上下文预算超限(2026-11-20):提示词文本 + 参考图视觉 token 合计超过 vLLM 上下文上限。
 * 重试必然同样失败(上游 400 decoder prompt longer than max_model_len),必须提前失败。
 */
const OPENH3_CONTEXT_BUDGET_EXCEEDED = 'OPENH3_CONTEXT_BUDGET_EXCEEDED';
/**
 * 音频口径校验失败(2026-11-23 复审):IR 产出里出现占位稿(如
 * "Quiet, hollow ambient room tone" 这类描述性占位而非真实音效描述)。
 * **这是确定性拒绝**:同一份输入重发必然同样被拒,而 official 通道每次重试都会
 * **重新向 MiniMax 云端 POST 一次 Context-IR 任务(计费)** → 旧实现因
 * isIrRetryable 对未识别消息默认返回 true 而把这类错误当可重试 → 白烧 N 次
 * 云端调用后整条 IR 仍失败(文档统计:三库里 18 条 official 占位稿正好命中)。
 * ⇒ 标记为不可重试(unrecoverable),与 OPENH3_DIRECT_OUTPUT_VALIDATION_FAILED 同款口径。
 */
const IR_AUDIO_PROTOCOL_INVALID = 'IR_AUDIO_PROTOCOL_INVALID';

/** 原始入参(adapter 的 request 字段或预热端点 body,均未经反AI后缀/标签转换) */
export interface MinimaxH3IrRawInput {
  /** 片段ID;缺失(非 drama 链路)时只做本地优化不读写专用表 */
  episodeId?: string;
  modelId: string;
  videoPrompt: string;
  duration?: number;
  ratio?: string;
  firstFrameUrl?: string;
  lastFrameUrl?: string;
  referenceImageUrls?: string[];
  /**
   * 独立参考音频(r2v 的 ref_audios):IR 只把 URL 作为缓存签名维度,
   * 音频本体不进文本 IR 模型;提示词里的 [音频N] 由 assemble 转成 <Audio N>。
   */
  referenceAudioUrls?: string[];
  /** fl2v 首帧兜底(对应 adapter 的 input.imageUrl) */
  imageUrl?: string;
  /** 手动重新优化:跳过缓存/旧任务续查强制重跑;仍保留同片段 inflight 单飞 */
  forceReprocess?: boolean;
}

/** 组装后的 IR 输入与失效比对所需的快照 */
export interface MinimaxH3IrInputs {
  prompt: string;
  ratio?: string;
  duration: number;
  imageUrls: string[];
  imageRoles: string[];
  /** 独立参考音频 URL(仅 r2v;用于缓存签名与 skill 参考清单) */
  audioUrls: string[];
  /** 参考媒体签名:换首/尾帧/参考图/参考音频同样视为失效(与 prompt 修改同等语义) */
  imagesSig: string;
}

/**
 * 导出的 IR 行(2026-11-06,供工作流导出 JSON 携带 IR 优化内容)
 *
 * 除产物外含**重建 IR 输入所需的全部要素**:参考图 URL 序列(导入时按新 URL
 * 重算 images_sig)、提示词快照(导入时角色/场景 id 重映射 → prompt 变 → 须重算)、
 * 时长/画幅/变体/后端(行可用性校验的其余维度)。
 */
export interface IrExportRow {
  /** 前端片段 id(IR 表 episode_id 即此 id) */
  episodeId: string;
  modelVariant: string;
  promptSnapshot: string;
  processedPrompt: string | null;
  irProcessed: boolean;
  duration: number;
  ratio: string;
  imagesSig: string;
  irBackend: string;
  /** 参考图 URL 序列:导入侧据此按新 URL 重算 images_sig */
  referenceImageUrls: string[];
}

/**
 * 导入的 IR 行(2026-11-06)
 *
 * referenceImageUrls / promptSnapshot 由**导入侧**按导入后的新状态提供
 * (URL 转存后已变、角色/场景 id 重映射后 prompt 已变)——
 * 后端据此重算 images_sig 与快照,使导入的 IR 行真正可命中缓存。
 */
export interface IrImportRow {
  episodeId: string;
  modelVariant: string;
  promptSnapshot: string;
  processedPrompt: string | null;
  duration: number;
  ratio: string;
  imagesSig?: string;
  irBackend: string;
  /**
   * 导入后的新参考图 URL 序列(r2v 用)
   *
   * 与 firstFrameUrl/lastFrameUrl 一起喂给 assembleMinimaxH3IrInputs 权威重算——
   * r2v 的 roles 恒为 reference_image,fl2v 的 roles 是 first_frame/last_frame,
   * 两者签名口径不同,故必须由权威函数按模板判定,不可手写拼接。
   */
  referenceImageUrls: string[];
  /** 导入后的首帧 URL(fl2v 用) */
  firstFrameUrl?: string;
  /** 导入后的尾帧 URL(fl2v 用) */
  lastFrameUrl?: string;
  /** 导入后的兜底图 URL(fl2v 的 imageUrl 兜底,与提交路径同口径) */
  imageUrl?: string;
  /**
   * 导入后的片段提示词(原始,未加反AI后缀)
   *
   * 后端据此用**权威的反AI后缀模板 + 标签转换**现算 prompt_snapshot ——
   * 前端复现会与提交路径漂移(反AI后缀是后端 prompt 模板,前端无权威副本)。
   */
  videoPrompt?: string;
}

/**
 * IR 缓存判定结果(权威口径,只读)
 * - cached: 缓存产物与当前提示词一致,可直接复用
 * - stale : 缓存存在但已失效(提示词/输入族变了/产物为空),需要重做 IR
 * - absent: 从未优化过,需要重做 IR
 */
export interface IrCacheCheckResult {
  status: 'cached' | 'stale' | 'absent';
  /** 人类可读原因(日志与前端提示用) */
  reason: string;
  /** 提示词差异摘要(仅 stale 且因提示词不一致时给出) */
  diff?: SnapshotDiff;
}

/** 提示词快照差异摘要 */
export interface SnapshotDiff {
  summary: string;
  /** 首个分歧点下标(-1 表示无分歧) */
  at: number;
  oldHead: string;
  newHead: string;
}

/**
 * 两个提示词快照的差异摘要(厂商层纯函数,便于单测)
 *
 * 只报「长度 + 首个分歧点前后各 40 字」——足够定位是提示词头部(主体清单)
 * 还是正文变了,又不会把整条提示词打进日志。
 */
export function describeSnapshotDiff(oldText: string, newText: string): SnapshotDiff {
  const a = oldText || '';
  const b = newText || '';
  const limit = Math.min(a.length, b.length);
  let at = 0;
  while (at < limit && a[at] === b[at]) at += 1;
  const window = 40;
  const start = Math.max(0, at - window);
  return {
    summary:
      `旧${a.length}字/现${b.length}字,首个分歧在第${at}字` +
      (at >= limit ? '(一方为另一方的前缀)' : ''),
    at,
    oldHead: a.slice(start, at + window).replace(/\s+/g, ' '),
    newHead: b.slice(start, at + window).replace(/\s+/g, ' '),
  };
}

/** 解析行内参考图 URL 序列(实体存 JSON 数组字符串;旧行为空) */
function parseRefImageUrls(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const arr = JSON.parse(raw);
    return Array.isArray(arr) ? arr.filter((u) => typeof u === 'string' && !!u) : [];
  } catch {
    return [];
  }
}

/**
 * 唯一约束冲突判定(2026-11-06)
 *
 * 并发导入同一 episodeId 时会撞唯一索引 idx_minimaxh3_prompt_cache_episode →
 * Postgres 23505 → 整个导入请求 500。识别后重查再更新即可,不中断整批导入。
 * 口径与仓库既有 ai-asset-proxy.service.ts 的 isUniqueConstraintError 一致。
 */
function isUniqueConstraintError(error: any): boolean {
  return (
    error?.code === '23505' ||
    error?.code === 'SQLITE_CONSTRAINT' ||
    error?.code === 'ER_DUP_ENTRY' ||
    error?.errno === 19 ||
    error?.errno === 1062
  );
}

// 单次 HTTP 超时与轮询参数(与 Python 节点一致:IR 通常 20~40s,高峰留足 10 分钟)
const HTTP_TIMEOUT_MS = 60_000;
const POLL_INTERVAL_MS = 3_000;
const POLL_MAX_ATTEMPTS = 200;
// 失败自动重试:MiniMax 偶发抖动/排队拒绝(429)/任务被云端判 failed 时,重新提交新
// IR 任务再试。次数与基准退避可由环境变量覆盖(退避按 2^(n-1) 翻倍:默认 5s→15s)
const IR_MAX_RETRY_TIMES = (() => {
  const n = parseInt((process.env.MINIMAXH3_IR_RETRY_TIMES || '').trim(), 10);
  return Number.isFinite(n) && n >= 1 ? Math.min(n, 5) : 3;
})();
const IR_RETRY_DELAY_BASE_MS = (() => {
  const n = parseInt((process.env.MINIMAXH3_IR_RETRY_DELAY_MS || '').trim(), 10);
  return Number.isFinite(n) && n >= 0 ? n : 5000;
})();
// IR 服务并发上限(2026-11-23 用户指令:「ENV 中增加 ir 服务的并发数,默认 5 个,其他的进入队列」)。
//
// 背景:原闸门(MINIMAXH3_IR_CLOUD_CONCURRENCY,默认 4)**只约束 official(MiniMax 云端)后端**——
//   skill(本地文本大模型)/openh3(本地 GPU sidecar)两条路径完全无限流,
//   批量生成视频时几十个片段的 IR 优化**一次性全部提交**给本地模型/GPU → 打爆(排队/OOM/超时全灭)。
//   这正是用户反馈的「批量先 IR 优化但没设定并发,全部一次提交」。
//
// 现在:闸门覆盖**全部** IR 后端(official/skill/openh3),并发数由 ENV 统一配置:
//   - MINIMAXH3_IR_CONCURRENCY:IR 服务的并发数(默认 5,范围 1~20),**全部后端生效**;
//   - MINIMAXH3_IR_CLOUD_CONCURRENCY:旧变量(仅 official 语义),仍设置时**优先于**新变量
//     (既有部署行为不变,避免升级即改并发)。
// 超出的调用在**进程内 FIFO 队列**等待,完成一个放行一个(与原 429 治理闸门同一机制)。
//
// official 后端的额外约束(保留):MiniMax 对「在途任务数」有账户级硬上限
// (实测 31 个任务同时在途时报 rate_limit_error task concurrency (1045),≤10 从未触发),
// 提交 POST 与轮询查询都计入任务并发 → 该后端的信号量必须覆盖「提交+轮询」整个生命周期。
const IR_SERVICE_CONCURRENCY = (() => {
  const legacy = parseInt((process.env.MINIMAXH3_IR_CLOUD_CONCURRENCY || '').trim(), 10);
  if (Number.isFinite(legacy) && legacy >= 1) return Math.min(legacy, 20);
  const n = parseInt((process.env.MINIMAXH3_IR_CONCURRENCY || '').trim(), 10);
  return Number.isFinite(n) && n >= 1 ? Math.min(n, 20) : 5;
})();
/**
 * IR 后端选择(2026-10-26 双后端;2026-10-28 加第三后端 openh3):
 * - official(默认):调 MiniMax 云端 /v2/h3_context_ir(现有行为,零变化);
 * - skill:不依赖 MiniMax 云端 IR,改用本地文本大模型按 MiniMax 官方开源的
 *   h3-prompt-writing skill(MiniMax-AI/MiniMax-H3,已本地化到 h3-skill/)把片段
 *   提示词改写为 H3 推荐结构。改写模型 id 由 MINIMAXH3_IR_SKILL_MODEL 配置
 *   (须为 model.json 中已注册的 text 模型,如 kimi-k3)。
 * - openh3:调自有 GPU 机上的 OpenH3-IR sidecar(见 openh3/openh3-client.ts),
 *   VL 模型真读参考图 + 编译校验,替代按素材计费的官方云端 IR(实测 ¥5-7/条)。
 * IR 任务流程(预热/专用表/单飞/重试/中止/状态查询)各后端完全一致,
 * 仅在 callContextIrApiLoop 内按本函数路由。云端并发闸门/task_id 续查仅 official 使用。
 *
 * SaaS 模式感知(2026-11-26):每次调用现取——有会员上下文时用该会员自备的
 * MINIMAXH3_IR_BACKEND(严格自备,**未选返回 ''=该会员 IR 不可用**);
 * 无上下文(定时器/非 SaaS)回退 env,env 也未配置时保持默认 official(现状口径)。
 * 为什么从顶层 const 改为函数:const 在 import 时求值一次,进程内所有会员共享
 * 同一后端;函数化后每个请求/任务按自己的上下文路由。
 */
const resolveIrBackend = (): 'official' | 'skill' | 'openh3' | '' => {
  const raw = getMemberEnvValue('MINIMAXH3_IR_BACKEND').trim().toLowerCase();
  if (raw === 'skill') return 'skill';
  if (raw === 'openh3') return 'openh3';
  if (raw === 'official') return 'official';
  return hasMemberEnvContext() ? '' : 'official';
};
/**
 * skill 后端改写用文本模型 id(每次现取;skill 模式必填,缺失时 isH3IrModel 返回 false)
 */
const resolveIrSkillModel = (): string =>
  getMemberEnvValue('MINIMAXH3_IR_SKILL_MODEL').trim();
/**
 * openh3 写作管线模式(briefs|direct,默认 briefs)——
 * briefs=h3ir 官方编译(compose+fix,实测修正轮退化击穿率 3/4);
 * direct=自研 sidecar 薄代理直喂 h3-skill 提示词(2026-10-29,提示词完全自控无修正轮)。
 */
const resolveIrOpenH3Mode = (): 'briefs' | 'direct' =>
  getMemberEnvValue('MINIMAXH3_IR_OPENH3_MODE').trim() === 'direct'
    ? 'direct'
    : 'briefs';
/**
 * openh3 后端 sidecar 地址(openh3 模式必填,缺失时 isH3IrModel 返回 false)
 *
 * 2026-11-24:只填到端口(如 `http://1.2.3.4:8080`),**不要带 `/v1/ir-write` 或 `?token=`**
 * —— `/v1/ir-write` 由 postOpenH3DirectWrite 自行拼接,写进去会被拼坏导致 401。
 */
const resolveIrOpenH3Url = (): string =>
  getMemberEnvValue('MINIMAXH3_IR_OPENH3_URL').trim();
/**
 * openh3 后端鉴权 token(可选;2026-11-24)
 *
 * 托管/网关版 IR 服务要求鉴权:token 以 `Authorization: Bearer <token>` 透传;
 * 自建 sidecar(ir-sidecar.py/ir-cap-relay.py)无鉴权,留空即可(不带 Authorization 头)。
 * token 必须走这个专门的环境变量,不能塞进地址的 query(会被路径拼接污染)。
 */
const resolveIrOpenH3Token = (): string =>
  getMemberEnvValue('MINIMAXH3_IR_OPENH3_TOKEN').trim();
/**
 * openh3 写作投入档位(fast/standard/max,默认 max)——
 * IR 质量优先(2026-10-28 用户定向"最佳方案"):max 给 h3ir 更多写作与修正轮次,
 * 慢约一档但 degraded 概率最低;吞吐敏感可降 standard
 */
const resolveIrOpenH3Effort = (): 'fast' | 'standard' | 'max' => {
  const v = getMemberEnvValue('MINIMAXH3_IR_OPENH3_EFFORT').trim().toLowerCase();
  return v === 'fast' || v === 'standard' ? v : 'max';
};
/**
 * 影响产物口径的 IR 配置画像(2026-11-26,SaaS 会员自备后端后必须入缓存签名):
 * 同一片段在不同 IR 后端/模式/改写模型下产物不同,旧口径「只按提示词+参考图签名」
 * 会让 A 会员 official 后端的缓存被 B 会员 openh3 复用 → 产物口径串用。
 * token 不入签(不影响产物,只影响鉴权)。
 */
const resolveIrBackendProfile = (): string =>
  [
    resolveIrBackend(),
    resolveIrSkillModel(),
    resolveIrOpenH3Url(),
    resolveIrOpenH3Mode(),
    resolveIrOpenH3Effort(),
  ].join('|');
// Context-IR 支持的画幅(与适配器 H3_RATIOS 一致);空串=adaptive
const H3_RATIOS = ['21:9', '16:9', '4:3', '1:1', '3:4', '9:16'];
// Context-IR 参考图上限(实测超 9 张报 400: invalid params, reference 场景参考图最多 9 张 (2013));
// 仅截 IR 输入,ComfyUI 生成仍用全量参考图
const MAX_IR_REFERENCE_IMAGES = 9;
/**
 * openh3 direct 参考图下载超时(2026-11-20):平台侧下载(取代 vLLM 侧抓图)。
 * 5MB 级大图实测要 6s,给 30s 余量;超时按「瞬时抖动」重试,仍失败则跳过该图。
 */
/**
 * 参考图下载超时(仅内联模式用)
 *
 * 2026-11-20 stable 实测:本机到自有存储的公网隧道 ~500KB/s,5.5MB 的图单张要 11s,
 * 并发摊薄后单张可达 30~60s → 超时必须给足(120s),否则大图会被误判失败。
 */
const IR_IMAGE_FETCH_TIMEOUT_MS = 120_000;
/**
 * 参考图可达性预检超时(2026-11-20,HEAD 轻量探测,不下正文)
 *
 * stable 实测单张 HEAD 0.2~0.6s、8 张并发 0.34s;给 15s 余量。
 * 预检只用于识别「确认已死」的地址(404/410/403/拒连/解析失败)——
 * 超时/5xx 一律按「活着但慢」处理,绝不因此丢图。
 */
const IR_PROBE_TIMEOUT_MS = 15_000;
/**
 * vLLM 上下文上限(env MINIMAXH3_IR_MAX_MODEL_LEN 覆盖,默认 61440:
 * 与服务器端 run-vllm.sh 的 --max-model-len 61440 对齐——65536 起不来:
 * KV 池需 8.00GiB > 7.87GiB 可用)。
 * 用于 direct 请求的预算保护:提示词文本 + 参考图视觉 token + 输出预算 超上限时,
 * 压缩输出预算或提前失败,而不是把必然 400 的请求发出去再重试 3 次。
 */
const IR_MAX_MODEL_LEN = (() => {
  const n = parseInt((process.env.MINIMAXH3_IR_MAX_MODEL_LEN || '').trim(), 10);
  return Number.isFinite(n) && n >= 8192 ? n : 61_440;
})();
/** direct 写作的输出 token 预算(IR 产物约 4~6k tokens,8192 是有余量的档) */
const IR_OUTPUT_TOKEN_BUDGET = 8192;
/** 输出预算下限:低于此值 IR 产物必被截断,不如早点失败 */
const IR_MIN_OUTPUT_TOKEN_BUDGET = 4096;
/**
 * 参考图内联预算(2026-11-20,env MINIMAXH3_IR_INLINE_MAX_BYTES 覆盖,单位字节)
 *
 * base64 内联让请求体按 ~1.33× 图片体积膨胀:6 张 5MB 大图 ≈ 40MB 请求体,
 * 且视频任务并发 5~15(各自触发一次 IR)→ Node 内存峰值不可忽视。
 * 超过预算就不内联,改送原始 URL(平台侧已下载成功,地址当下必然可达)。
 * 0 = 完全关闭内联(只做平台侧可达性校验,图仍由 vLLM 抓)。
 */
const IR_INLINE_MAX_BYTES = (() => {
  const n = parseInt((process.env.MINIMAXH3_IR_INLINE_MAX_BYTES || '').trim(), 10);
  // 默认 16MB(开启):vLLM 自己抓远程图会撞抓图超时(默认 5s,大图 11s+ → 500 空 message),
  // 平台侧下载+压缩后内联可彻底消除这个失败模式(请求体 22MB → 1.1MB)。
  // 平台侧下载慢(隧道 ~500KB/s)由「跨请求去重 + 全局并发闸门 + 120s 超时」兜住,
  // 且下载失败的图会退回原始 URL(不丢图)。
  return Number.isFinite(n) && n >= 0 ? n : 16 * 1024 * 1024;
})();
/**
 * 进程级「内联不可用」标记(2026-11-20)
 *
 * 服务器端 vLLM 若不接受 data URL,第一次被 4xx 拒绝后本进程内一律改送原始 URL,
 * 不在每条片段上重复试错(每个片段重试一次 = 多烧一次 60~90s 的 GPU 写作)。
 * 进程重启即复位;也可直接用 MINIMAXH3_IR_INLINE_MAX_BYTES=0 永久关闭内联。
 */
let inlineUnsupported = false;

/**
 * IR 输入口径版本号:混入 imagesSig 哈希,参考媒体组装规则变化时 +1,全部旧缓存行
 * 自动整体失效(下一次提交重跑一次后重写新口径),让「口径升级导致的整体失效」在日志里
 * 可解释(失配即重跑,重跑即升级),且未来再改口径时无需手工清表。
 * v3(2026-10-24):衍生尾帧不再进 IR 输入——前端按 model.supports.context_ir 门控,
 * 尾帧走 derivativeFirstFrames 字段由适配器在 IR 返回后拼接;deriveIrView/repackIrResult
 * 剥离机制整体移除(原剥离正则在提交路径因 <Picture 1> 格式静默失效,预热与提交口径
 * 永远不一致,衍生片段 IR 被双跑)。v3 起 IR 输入=片段基础态,预热与提交天然同源。
 * v4(2026-11-01):新增画外音结构、对白纯度与音乐一致性质量门;旧 official/skill/direct
 * 成功产物未经过新校验,按片段使用时懒重算一次,成功后正常复用。
 * v5-direct(2026-11-02):仅 openh3 direct 缓存签名升级——新增 Subject/speaker 对齐、
 * 源色彩与牌面视觉事实质量门;旧 direct 坏稿缓存下次使用时一次性懒重算。official/skill
 * 缓存签名保持 v4,不做无谓整体失效。
 * v6-direct(2026-11-04):新增角色→参考图绑定一致性闸门(角色面部图错位/丢失即拒收)、
 * 牌面点数花色漂移闸门、牌面提前露出补词;direct 输入侧注入「角色→参考图」硬绑定块。
 * 本次改的是 direct 的**消息内容**(不在 inputs.prompt 里),imagesSig 不变 → 必须靠
 * 版本号强制失效,否则命中的旧 direct 错乱稿会被直接复用(命中缓存不重新校验)。
 */
/**
 * v5(2026-11-26):签名混入 IR 配置画像(resolveIrBackendProfile)——SaaS 模式下
 * 会员各自备 IR 后端/模式/改写模型,不同配置产物口径不同,必须入签隔离缓存。
 * 旧缓存(v4/v6-direct)按口径升级规则整体懒失效、重算一次。
 */
const IR_INPUT_SCHEMA_VERSION = 'v5';
const IR_DIRECT_SCHEMA_VERSION = 'v7-direct';

/**
 * 组装 IR 输入(单一来源):与 comfyui-video.adapter.ts submit() 的
 * 反AI后缀、标签转换、ratio/duration 决策、参考媒体组装逐项对齐。
 */
export function assembleMinimaxH3IrInputs(opts: {
  isFl2v: boolean;
  isR2v: boolean;
  prompt: string;
  duration?: number;
  ratio?: string;
  firstFrameUrl?: string;
  lastFrameUrl?: string;
  referenceImageUrls?: string[];
  referenceAudioUrls?: string[];
  imageUrl?: string;
}): MinimaxH3IrInputs {
  // 1) prompt 由调用方先经 appendVideoPromptDirectives(反AI后缀,指纹防重幂等)处理;
  //    本纯函数只做确定性转换,便于单测与双端复用。
  let prompt = (opts.prompt || '').trim();
  // 2) 标签转换(与适配器一致;<Video N>/<Picture N> 幂等;[图N] 与 [图片N] 都是生产形态)
  //    独立参考音频只走 r2v(adapter 也只在 r2v 模板注入 ref_audios),上限与官方节点一致。
  const audioUrls = opts.isR2v
    ? (opts.referenceAudioUrls || []).filter(Boolean).slice(0, H3_MAX_REF_AUDIOS)
    : [];
  if (opts.isR2v) {
    // skill 后端改写模型只处理文本、不提供视频参考(视频由 ComfyUI 适配器在 IR
    // 返回后按 <Video N> 注入 ref_videos)。若在 IR 输入里把 [视频N] 转成 <Video N>,
    // skill 会按官方 REF2V 指南保留该引用,而质量门 h3-output-quality 无条件拒收
    // <Video N>(「输出含 <Video N> 幻觉引用(未附视频)」) → 确定性失败重试2次白跑
    // (每次最长5分钟,即用户感知的「IR优化时间特别长」)。
    // 保留 [视频N] 原样:下游适配器提交时仍会转成 <Video N>,视频参考不丢。
    // official/openh3 后端仍需视频引用寻址,保持原转换口径(非目标路径零改动)。
    if (resolveIrBackend() !== 'skill') {
      prompt = prompt.replace(/\[视频(\d+)\]/g, '<Video $1>');
    }
    prompt = prompt.replace(/\[图片?(\d+)\]/g, '<Picture $1>');
    // [音频N] → <Audio N>,并按实际挂载数剔除越界引用——否则 IR 改写会凭空保留
    // 一个没有音频槽位的 <Audio N>,出片时模型点名不到素材。
    prompt = normalizeAudioReferenceTags(prompt, audioUrls.map((_, i) => i));
  }
  // 3) ratio 决策:fl2v/r2v 恒 adaptive 不传;t2v 非法值回退 16:9
  const ratioParam = (opts.ratio || '').trim();
  const ratio = opts.isFl2v
    ? undefined
    : ratioParam && H3_RATIOS.includes(ratioParam)
      ? ratioParam
      : opts.isR2v
        ? undefined
        : '16:9';
  // 4) duration 夹取 4~15
  const duration = Math.min(15, Math.max(4, Math.round(Number(opts.duration) || 5)));
  // 5) 参考媒体(与适配器 L398-408 一致,含 fl2v 的 imageUrl 兜底;roles 保持原表达式语义);
  //    r2v 超过 MiniMax IR 上限 9 张时截取前 9 张(角色形象照在前,优先保留)
  const imageUrls = opts.isFl2v
    ? [opts.firstFrameUrl || opts.imageUrl || '', opts.lastFrameUrl || ''].filter(Boolean)
    : opts.isR2v
      ? (opts.referenceImageUrls || []).filter(Boolean).slice(0, MAX_IR_REFERENCE_IMAGES)
      : [];
  // fixes-20261101-1 引用越界治理:r2v 参考图截断到 9 张后,prompt 里超出范围的
  // <Picture N> 引用必须同步剔除——否则 skill 校验「输出引用越界 <Picture 10>(附件共 9 张)」
  // 确定性失败(实测 11 张参考图片段 3 次提交全部白跑:每次 IR 内部重试2次×5分钟硬超时)。
  // 只剔除标签本身,不重编号(1~9 保持原序号,与保留附件一一对应)。
  if (opts.isR2v) {
    const kept = imageUrls.length;
    if ((opts.referenceImageUrls || []).filter(Boolean).length > kept) {
      prompt = prompt.replace(/<Picture (\d+)>/g, (m, n) =>
        Number(n) > kept ? '' : m,
      );
    }
  }
  const imageRoles = opts.isFl2v
    ? ['first_frame', 'last_frame']
    : imageUrls.map(() => 'reference_image');
  const imagesSig = createHash('sha1')
    .update(
      // 首行为口径版本号(direct 使用独立版本,official/skill 不受影响;旧 direct 坏稿懒重算)
      `${resolveIrBackend() === 'openh3' && resolveIrOpenH3Mode() === 'direct' ? IR_DIRECT_SCHEMA_VERSION : IR_INPUT_SCHEMA_VERSION}\n` +
      // 第二行为 IR 配置画像(2026-11-26 SaaS 会员自备后端):后端/改写模型/sidecar/
      // 模式/档位都会改变产物口径,必须入签,否则不同会员的缓存互相串用。
      // token 不入签(只影响鉴权,不影响产物)。版本号已随之 bump(v5/v7-direct),
      // 旧缓存行整体失效、按新口径懒重算一次。
      `${resolveIrBackendProfile()}\n` +
      imageUrls
        .map((url, i) => `${url}${imageRoles[i] || ''}`)
        .join('\n') +
      // 参考音频只在真的挂了音频时入签:无音频的存量片段签名逐字节不变,
      // 既有的 IR 缓存行不会因为本次升级整体失效(零回归)。
      (audioUrls.length > 0
        ? `\n${audioUrls.map((url) => `audio:${url}`).join('\n')}`
        : ''),
    )
    .digest('hex');
  return { prompt, ratio, duration, imageUrls, imageRoles, audioUrls, imagesSig };
}

/**
 * IR 输入族(2026-11-07 新增):决定 IR 输入组装方式的最小维度。
 *
 * IR 的输入(assembleMinimaxH3IrInputs)只由两件事决定:
 * ① 「族」(isFl2v / isR2v)——决定标签转换([图片N]→<Picture N>)、画幅决策(fl2v/r2v 恒 adaptive)、
 *    参考媒体组装(fl2v=首尾帧 / r2v=参考图 / t2v=无);
 * ② 提示词 / 时长 / 画幅 / 参考媒体本身。
 *
 * **族与具体变体 id 无关**:h3-r2v / h3-r2v-accel / h3-r2v-hd / h3-r2v-turbo /
 * h3-r2v-optimized / h3-r2v-turbo-fast 六个变体的 workflow 模板里 r2v 节点结构逐字相同
 * → 同族变体之间 IR 输入逐字节相同 → IR 产物可互相复用。
 *
 * 修法由来:缓存可用性判定此前用「精确变体 id」比 model_variant,于是换视频模型变体
 * (哪怕只是 r2v → r2v-accel)必然判失效 → 每片段真实重跑一次 IR(¥5-7/片段、20~95s)。
 * 实测 stable 11 月 986 次 IR preprocess 请求里,24 次由变体切换触发
 * (22 次为 r2v→r2v-accel,reprocess=false,即用户并未要求重优化)——纯属白跑。
 */
export type IrModelClass = 'r2v' | 'fl2v' | 't2v' | 'unknown';

/**
 * 由 workflow 模板推导 IR 输入族(权威口径:与 buildInputs 的 isFl2v/isR2v 判定**逐行同构**)。
 * 模板缺失 → 'unknown'(调用方按保守口径处理:退回精确变体 id 比较,不跨族复用)。
 *
 * ⚠️ 混合模板(同时含 r2v 与 load_first)→ 'unknown':
 * buildInputs 里 isFl2v / isR2v 是各自独立算的,混合模板的真实组装是
 * 「fl2v 的媒体组装 + r2v 的标签转换」的混合体,任何单一族都描述不了它 → 判 unknown(保守重跑)。
 * 当前 10 个模板无一混合(h3-r2v* 只有 r2v;h3-fl2v 只有 load_first;h3-t2v 只有 i2v)。
 */
export function irModelClassFromTemplate(
  template: Record<string, unknown> | null | undefined,
): IrModelClass {
  if (!template) return 'unknown';
  const isFl2v = !!template['load_first'];
  const isR2v = !!template['r2v'];
  if (isFl2v && isR2v) return 'unknown'; // 混合模板:任何单一族都描述不了 → 保守
  if (isR2v) return 'r2v';
  if (isFl2v) return 'fl2v';
  return 't2v';
}

/**
 * 由 supports 能力位推导 IR 输入族(**前端同口径**,后端仅用于「前后端口径一致」校验)。
 * 前端拿不到 workflow 模板,只能按 supports 推导;两侧口径必须一致,
 * 否则前端可能误判「同族可跳过预热」而后端判失效 → IR 退化成「视频提交内同步跑」。
 * 一致性由 minimaxh3-ir.model-class.spec.ts 固化(逐变体断言两侧相等)。
 */
export function irModelClassFromSupports(
  supports: Record<string, any> | null | undefined,
): IrModelClass {
  if (!supports) return 'unknown';
  if (supports.reference_image === true) return 'r2v';
  if (supports.first_last_frame === true) return 'fl2v';
  return 't2v';
}

@Injectable()
export class MinimaxH3IrService {
  private readonly logger = new Logger('MinimaxH3IrService');
  /** 进程内单飞:同 episodeId(或同提示词)并发只调一次 MiniMax,其余 await 同一 Promise */
  private readonly inflight = new Map<string, Promise<string>>();
  /** 每片段最近一次 IR 失败原因(供前端 IR 任务条目 failTask 展示) */
  private readonly lastErrorByEpisode = new Map<string, string>();
  /** 每片段当前 IR 进程的第几次尝试(1 起,终态清理;status 端点 attempts 字段展示重试进度) */
  private readonly attemptsByEpisode = new Map<string, number>();
  /** 被单独取消的片段(运行中任务尽力取消联动):其 IR 轮询下一拍中止 */
  private readonly abortedEpisodes = new Set<string>();
  /** 强日志开关:默认开(测试期),MINIMAXH3_IR_DEBUG=false 时只保留关键节点日志 */
  private readonly debug =
    (process.env.MINIMAXH3_IR_DEBUG || '').trim().toLowerCase() !== 'false';

  // ===== 控制台镜像(前端 console 实时观察后端 IR 链路) =====
  /** 全局递增序号(前端按 afterSeq 增量拉取) */
  private static mirrorSeq = 0;
  /** 最近日志环形缓冲(容量 600 条,足够一整段 IR 全链路) */
  private readonly mirrorBuffer: Array<{
    seq: number;
    ts: string;
    level: string;
    msg: string;
  }> = [];

  /** 单条日志双写:打后端日志 + 进镜像缓冲(前端经 GET minimaxh3-ir/logs 轮询镜像到 console) */
  private emit(level: 'log' | 'warn', message: string): void {
    const logger = this.logger;
    if (level === 'warn') logger.warn(message);
    else logger.log(message);
    this.mirrorBuffer.push({
      seq: ++MinimaxH3IrService.mirrorSeq,
      ts: new Date().toISOString(),
      level,
      msg: message,
    });
    if (this.mirrorBuffer.length > 600) {
      this.mirrorBuffer.splice(0, this.mirrorBuffer.length - 600);
    }
  }

  /** 增量拉取镜像日志;head=当前缓冲最新序号(前端据此检测后端重启并重置游标) */
  recentLogs(afterSeq = 0): {
    entries: Array<{ seq: number; ts: string; level: string; msg: string }>;
    head: number;
  } {
    const entries = this.mirrorBuffer.filter((e) => e.seq > afterSeq);
    const head = this.mirrorBuffer.length
      ? this.mirrorBuffer[this.mirrorBuffer.length - 1].seq
      : 0;
    return { entries, head };
  }

  /** 外部模块(如适配器)的 IR 相关日志也进镜像 */
  note(message: string): void {
    this.emit('log', message);
  }

  // ===== IR 服务并发信号量(2026-10-25 429 治理 → 2026-11-23 覆盖全部后端) =====
  /** 当前在途 IR 任务数(official=提交 POST 到轮询结束的完整生命周期;skill/openh3=整次改写调用) */
  private irServiceInflight = 0;
  /** 等待槽位的唤醒队列(FIFO,先到先得——预热与提交兜底共享同一闸门) */
  private irServiceWaiters: Array<() => void> = [];

  /**
   * 惰性兜底:实例可能是 `Object.create(Service.prototype)` 构造(本仓 10 个 IR 单测都这么造,
   * 走不到构造器 → 类字段初始值未执行)→ 闸门计数/队列为 undefined 会直接抛
   * "Cannot read properties of undefined"。生产路径走构造器,这里只是让闸门对任意构造方式都安全。
   */
  private ensureIrServiceGateState(): void {
    if (typeof this.irServiceInflight !== 'number' || !Number.isFinite(this.irServiceInflight)) {
      this.irServiceInflight = 0;
    }
    if (!Array.isArray(this.irServiceWaiters)) this.irServiceWaiters = [];
  }

  /**
   * 申请一个 IR 在途槽位:
   * - 有空位 → **同步取位并返回 undefined**(调用方无需 await,热路径不引入额外微任务);
   * - 已满   → 返回 Promise,排队等待(唤醒后由调用方补中止检查)。
   */
  private acquireIrServiceSlot(): Promise<void> | undefined {
    this.ensureIrServiceGateState();
    if (this.irServiceInflight < IR_SERVICE_CONCURRENCY) {
      this.irServiceInflight++;
      return undefined;
    }
    return new Promise<void>((resolve) => {
      this.irServiceWaiters.push(() => {
        this.irServiceInflight++;
        resolve();
      });
    });
  }

  /** 释放槽位并唤醒下一个等待者 */
  private releaseIrServiceSlot(): void {
    this.ensureIrServiceGateState();
    this.irServiceInflight = Math.max(0, this.irServiceInflight - 1);
    const next = this.irServiceWaiters.shift();
    if (next) next();
  }

  /** 排队等待期间的统一中止检查(唤醒后立即校验,避免给已清空的队列发无用请求) */
  private assertNotAborted(episodeId: string | undefined, epochAtStart: number): void {
    if (MinimaxH3IrService.clearEpoch !== epochAtStart) {
      throw new Error('IR 已中止(视频队列被一键清空)');
    }
    if (episodeId && this.abortedEpisodes.has(episodeId)) {
      throw new Error('IR 已中止(片段任务被取消)');
    }
  }

  // ===== 一键清空联动 =====
  /** 清空纪元(静态):clear-video 端点触发 +1,所有在途 IR 轮询检测到变化即中止 */
  private static clearEpoch = 0;

  /**
   * 一键清空联动:中止全部在途 IR(下一轮询拍生效)。被中止的 IR 抛错 →
   * 处理器退款 → Bull 重试 → 守卫 acquire 检查点消费预置取消标记 → discard,
   * 不再复活、不再提交 ComfyUI。
   */
  abortAllInflight(): void {
    MinimaxH3IrService.clearEpoch++;
    this.emit(
      'warn',
      `[IR中止] 一键清空触发,clearEpoch=${MinimaxH3IrService.clearEpoch},全部在途 IR 轮询将在下一拍中止`,
    );
  }

  /**
   * 单片段尽力取消(任务面板取消运行中任务联动):其 IR 轮询下一拍中止。
   * 新一轮 resolveForSubmit 会清除该标记,不影响下次生成。
   */
  abortEpisode(episodeId: string): void {
    this.abortedEpisodes.add(episodeId);
    this.emit(
      'warn',
      `[IR中止] 片段取消联动 episode=${episodeId},其 IR 轮询将在下一拍中止`,
    );
  }

  /**
   * 批量查询各片段的 IR 状态(前端 IR 任务条目轮询用):
   * processing=在途(inflight) / irProcessed=已完成入表(可直接复用) / error=最近失败原因
   * / attempts=在途任务当前第几次尝试(重试进度展示,终态无此字段)
   */
  async statusForEpisodes(
    episodeIds: string[],
  ): Promise<
    Record<
      string,
      { processing: boolean; irProcessed: boolean; error?: string; attempts?: number }
    >
  > {
    const out: Record<
      string,
      { processing: boolean; irProcessed: boolean; error?: string; attempts?: number }
    > = {};
    for (const id of episodeIds) {
      const row = await this.repo.findOne({ where: { episode_id: id } });
      const error = this.lastErrorByEpisode.get(id);
      const attempts = this.attemptsByEpisode.get(id);
      out[id] = {
        processing: this.inflight.has(id),
        irProcessed: !!row?.ir_processed,
        ...(error ? { error } : {}),
        ...(this.inflight.has(id) && attempts ? { attempts } : {}),
      };
    }
    return out;
  }

  constructor(
    @InjectRepository(MinimaxH3PromptCacheEntity)
    private readonly repo: Repository<MinimaxH3PromptCacheEntity>,
    private readonly modelConfig: ModelConfigService,
    private readonly videoProcessing: VideoProcessingService,
    private readonly modelSDK: ModelSDKService,
  ) {
    this.logger.log(
      `[MinimaxH3IrService] fixes-20261022-1 已加载: task_id续查(中止不丢结果,重启零重复IR,快照一致才续查,失效自动回落POST)/IR已中止穿透重试循环+processor discard守卫/衍生首帧片段排除启动预热(前端)` +
      '\n' +
      `[MinimaxH3IrService] fixes-20261023-2 已加载: IR输入口径版本号(IR_INPUT_SCHEMA_VERSION,混入imagesSig,口径升级旧缓存行自动整体失效)/前端续跑批量补齐IR预热(batchVideoQueue prewarmH3IrItems 新启动+续跑共用出口,根治续跑每片段串行重跑5分钟IR)\n` +
      `[MinimaxH3IrService] fixes-20261024-1 已加载(v3口径): 衍生尾帧IR输入剥离改为契约式——前端按model.supports.context_ir门控,尾帧走derivativeFirstFrames字段,IR输入=片段基础态(预热与提交天然同源,缓存签名不含运行时尾帧);deriveIrView/repackIrResult剥离机制整体移除(原标记正则在提交路径因<Picture 1>格式静默失效致IR双跑);衍生尾帧由comfyui适配器在IR返回后追加为参考数组末位并按分镜注入引导语/批量预热过滤放开全部context_ir片段(前端)\n` +
        ` | fixes-20261021-1 基线: IR写死强制启用(MINIMAXH3_IR_ENABLED env 开关已移除)/失败自动重试3次(429/5xx/任务failed可重试,4xx直败,退避5s起)/重试进度attempts字段/全链路强日志+控制台镜像+一键清空&单片段中止(运行中任务尽力取消联动)/参考图>9截断/片段IR状态查询`,
    );
    const backendPrereq =
      resolveIrBackend() === 'official'
        ? 'MINIMAX_API_KEY + comfyui provider + supports.context_ir'
        : resolveIrBackend() === 'openh3'
          ? `MINIMAXH3_IR_OPENH3_URL=${resolveIrOpenH3Url() || '(未配置!)'} + comfyui provider + supports.context_ir,不依赖MINIMAX_API_KEY`
          : `MINIMAXH3_IR_SKILL_MODEL=${resolveIrSkillModel()}(已注册text模型) + comfyui provider + supports.context_ir,不依赖MINIMAX_API_KEY`;
    this.logger.log(
      `[MinimaxH3IrService] 当前状态: ✅强制启用(判定三要素: ${backendPrereq};官方 minimaxi 渠道不受影响,始终自带 IR) | IR后端=${resolveIrBackend()}${process.env.MINIMAXH3_IR_BACKEND ? '(env覆盖)' : '(默认)'}${resolveIrBackend() === 'skill' ? ` 改写模型=${resolveIrSkillModel() || '(未配置!)'}` : resolveIrBackend() === 'openh3' ? ` sidecar=${resolveIrOpenH3Url() || '(未配置!)'} mode=${resolveIrOpenH3Mode()}${process.env.MINIMAXH3_IR_OPENH3_MODE ? '(env)' : ''}` : ''} | IR服务并发闸门=${IR_SERVICE_CONCURRENCY}${process.env.MINIMAXH3_IR_CLOUD_CONCURRENCY ? '(env覆盖:旧变量MINIMAXH3_IR_CLOUD_CONCURRENCY)' : process.env.MINIMAXH3_IR_CONCURRENCY ? '(env覆盖)' : '(默认5)'}(2026-11-23:全部后端生效,超闸门在进程内FIFO排队;official 另受MiniMax账户级在途上限约束)`,
    );
    if (resolveIrBackend() === 'skill' && !resolveIrSkillModel()) {
      this.logger.warn(
        '[MinimaxH3IrService] MINIMAXH3_IR_BACKEND=skill 但未配置 MINIMAXH3_IR_SKILL_MODEL,H3 片段将跳过 IR 用原始提示词直出',
      );
    }
    // 2026-11-07 IR 输入族口径自检(启动即跑,只读,失败不影响主流程):
    // 前端按 supports 推导族(irModelClassFromSupports),后端按 workflow 模板推导族
    // (irModelClassFromTemplate)。两侧必须一致——否则前端可能误判「同族可跳过预热」
    // 而后端判失效 → 该片段 IR 没跑 → 退化成「视频提交内同步跑 20~95s」。
    try {
      const mismatched: string[] = [];
      const checked: string[] = [];
      // 覆盖 comfyui provider 下**全部** context_ir 变体(含未启用):
      // 未启用变体日后被启用时会带着潜在的口径不一致上线,届时再发现就晚了
      const comfyVariants =
        this.modelConfig.getProviderConfig('comfyui')?.variants ||
        this.modelConfig.getEnabledVariants().filter(
          (v) => this.modelConfig.findProviderByVariantId(v.id) === 'comfyui',
        );
      for (const v of comfyVariants) {
        const supports = (v as { supports?: Record<string, any> }).supports;
        if (supports?.context_ir !== true) continue;
        const supportsClass = irModelClassFromSupports(supports);
        const templateClass = this.irModelClassOf(v.id);
        checked.push(`${v.id}=${templateClass}`);
        if (supportsClass !== templateClass) {
          mismatched.push(`${v.id}(supports=${supportsClass}/模板=${templateClass})`);
        }
      }
      if (mismatched.length > 0) {
        this.logger.warn(
          `[MinimaxH3IrService] ⚠️ IR 输入族口径不一致(前端 supports 推导 vs 后端 workflow 模板推导): ${mismatched.join(', ')}` +
            '——前端可能误判同族而跳过后端预热,IR 退化为视频提交内同步执行;请修正 model.json supports 或对应 workflow 模板',
        );
      } else {
        this.logger.log(
          `[MinimaxH3IrService] 2026-11-07 已加载: IR 缓存键的模型维度改为「IR 输入族」(r2v/fl2v/t2v)——` +
            `同族换变体(如 r2v→r2v-accel)复用已有产物,不再每片段重跑一次付费 IR;跨族仍判失效重跑。族口径自检通过: ${checked.join(', ')}`,
        );
      }
    } catch (e) {
      this.logger.warn(
        `[MinimaxH3IrService] IR 输入族口径自检失败(不影响主流程): ${(e as Error)?.message || e}`,
      );
    }
    if (resolveIrBackend() === 'openh3') {
      if (!resolveIrOpenH3Url()) {
        this.logger.warn(
          '[MinimaxH3IrService] MINIMAXH3_IR_BACKEND=openh3 但未配置 MINIMAXH3_IR_OPENH3_URL,H3 片段将跳过 IR 用原始提示词直出',
        );
      } else {
        // 启动探测(不阻塞,不作为启用门槛):sidecar 可能晚于本后端拉起,
        // 不可达仅记 warn——真正提交时按可重试错误进既有重试循环
        void fetchOpenH3Capabilities(resolveIrOpenH3Url(), 10_000).then((caps) => {
          if (caps) {
            this.logger.log(
              `[MinimaxH3IrService] openh3 sidecar 探测成功 url=${resolveIrOpenH3Url()} capabilities=${JSON.stringify(caps).slice(0, 300)}`,
            );
          } else {
            this.logger.warn(
              `[MinimaxH3IrService] openh3 sidecar 探测失败 url=${resolveIrOpenH3Url()}(不可达或非200;请检查 5090 侧 h3ir serve,部署手册 providers/comfyui/openh3/README.md)`,
            );
          }
        });
      }
    }
  }

  /** 调试日志(带统一前缀;debug 关闭时跳过细节输出) */
  private dbg(message: string, ...args: any[]): void {
    if (!this.debug) return;
    this.emit('log', `[调试] ${message}${args.length ? ` ${args.join(' ')}` : ''}`);
  }

  private preview(text: string, len = 120): string {
    const t = (text || '').replace(/\s+/g, ' ');
    return t.length > len ? `${t.slice(0, len)}…(${text.length}字)` : `${t}(${text.length}字)`;
  }

  /**
   * 是否适用于本地 IR 处理(2026-10-21 写死强制;2026-10-26 起按后端区分前置条件):
   * comfyui provider 的变体 + supports.context_ir === true,且当前后端凭证齐备——
   * official 后端要求 MINIMAX_API_KEY;skill 后端要求 MINIMAXH3_IR_SKILL_MODEL
   * 已配置且为已注册变体;openh3 后端要求 MINIMAXH3_IR_OPENH3_URL 已配置
   * (2026-10-28,均不要求 MiniMax key)。
   * 任一不满足都不处理(适配器侧直接用原始提示词)。不设 env 总开关——
   * ComfyUI 的 minimax H3 必须 IR,开关只会制造 dev/prod 漂移型静默故障。
   */
  isH3IrModel(modelId: string): boolean {
    const backend = resolveIrBackend();
    // SaaS 模式下会员未选 IR 后端 → IR 不可用(适配器侧报错引导填写)
    if (!backend) return false;
    if (backend === 'official') {
      // SaaS 模式感知:有会员上下文时判该会员自备的 MINIMAX_API_KEY(严格自备)
      const keyConfigured = !!getMemberEnvValue('MINIMAX_API_KEY').trim();
      if (!keyConfigured) return false;
    } else if (backend === 'openh3') {
      // openh3 后端:sidecar 地址必须已配置(不依赖 MINIMAX_API_KEY,同 skill 先例)
      if (!resolveIrOpenH3Url()) return false;
    } else {
      // skill 后端:改写模型必须已配置且在 model.json 注册(类型由 model.json 约束为 text)
      if (!resolveIrSkillModel()) return false;
      if (!this.modelConfig.findVariant(resolveIrSkillModel())) return false;
    }
    if (this.modelConfig.findProviderByVariantId(modelId) !== 'comfyui') {
      return false;
    }
    const supports = this.modelConfig.findVariant(modelId)?.supports;
    return supports?.context_ir === true;
  }

  /**
   * IR 不可用时的具体缺项提示(SaaS 会员提交 H3 视频的硬报错文案用,2026-11-26)
   *
   * - 有会员上下文且缺配置 → 返回引导填写的人类可读文案
   * - 无会员上下文(管理员部署侧缺配置/定时器)→ 返回 null,调用方走原有
   *   「静默跳过 IR 用原始提示词」逻辑(不改变既有部署行为,零回归)
   */
  getMissingConfigHint(): string | null {
    if (!hasMemberEnvContext()) return null;
    const backend = resolveIrBackend();
    if (!backend) {
      return '尚未选择 H3 提示词优化(IR)后端,请在右上角「设定」的「ComfyUI 与 IR」分组中选择(MINIMAXH3_IR_BACKEND)';
    }
    if (backend === 'official' && !getMemberEnvValue('MINIMAX_API_KEY').trim()) {
      return 'IR 后端为 official 但未配置 MiniMax API Key,请在右上角「设定」中填写(MINIMAX_API_KEY)';
    }
    if (backend === 'skill') {
      const skillModel = resolveIrSkillModel();
      if (!skillModel) {
        return 'IR 后端为 skill 但未配置改写模型 ID,请在右上角「设定」中填写(MINIMAXH3_IR_SKILL_MODEL)';
      }
      // 改写模型填了但未注册:管理员侧问题(部署配置),不引导会员,返回 null 走原逻辑
      if (!this.modelConfig.findVariant(skillModel)) return null;
    }
    if (backend === 'openh3' && !resolveIrOpenH3Url()) {
      return 'IR 后端为 openh3 但未配置服务地址,请在右上角「设定」中填写(MINIMAXH3_IR_OPENH3_URL)';
    }
    return null;
  }

  /**
   * adapter submit() 调用:返回优化后的提示词(原样替换 prompt)。
   * episodeId 存在 → 查/写专用表;缺失(非 drama 链路) → 只做本地优化不缓存。
   * IR 失败抛错(硬失败,不回退原始提示词,与节点语义一致)。
   */
  async resolveForSubmit(raw: MinimaxH3IrRawInput): Promise<string> {
    const optimized = await this.resolveForSubmitCore(raw);
    return this.spliceSupplementaryBlocks(optimized, raw.videoPrompt);
  }

  /**
   * 音频业务口径:归一 + 校验(2026-11-22 复审 HIGH-3/HIGH-4)
   *
   * 业务铁律(唯一事实源:前端 VIDEO_PROMPT_SUFFIX + EPISODE_GENERATION.md §符号规范):
   * - **禁止模型生成背景音乐** —— 背景音乐由后期统一配轨,模型生成的配乐与整集混音冲突;
   * - **环境音必须有** —— 情绪与氛围由环境音效与对白承载。
   *
   * - 归一:`non_diegetic_music` 段强制为 `N/A`。用归一而非拒收,是因为 official
   *   后端(MiniMax 云端)按官方指南**必然**写配乐(实测 1852 条产物里 73 条写了
   *   真实配乐,全部来自 official),若拒收该后端将完全不可用。
   * - 校验:`overall_soundscape` 段必须有实质环境音(空段 / 「Room tone.」占位 / 否定式
   *   「no footsteps, no wind, only silence」都判不合格)。
   *
   * **四条 IR 路径(skill / openh3-direct / openh3-brief / official)统一走这里** ——
   * 此前只有 skill 与 direct 走完整质量门,brief 与 official 完全绕过
   * (2026-11-22 复审 HIGH-4)。
   */
  private applyAudioProtocol(
    text: string,
    episodeId?: string,
  ): { text: string; invalid: string | null } {
    const audio = normalizeAndCheckH3Audio(text);
    if (audio.musicNormalized) {
      this.emit(
        'log',
        `[IR音频口径] episode=${episodeId || '(无)'} non_diegetic_music 已归一为 N/A` +
          `(业务铁律:禁背景音乐,后期统一配轨)`,
      );
    }
    return { text: audio.text, invalid: audio.invalid };
  }

  /**
   * 2026-10-29 IR 产物补挂(过渡期):实测 Context-IR 产物系统性丢失输入中的通用表演
   * 质量块(【表演指令…】,official/skill 字面保留率均为 0)与反 AI 禁令块(无字幕/水印/
   * 分身/人眼发光/普通话——official 387 行近乎全丢,skill 约半数保留)。在 IR 出口把两块
   * 补挂回**返回值尾部**(不影响 brief 头部结构):
   * - 表演质量块:从原始提示词按标记提取(与剧本分解模板同源,单一事实源,不新建资产);
   * - 禁令块:复用 videoProcessing.appendVideoPromptDirectives(ANTI_AI_SUFFIX +
   *   VIDEO_NEGATIVES,指纹幂等——skill 已保留的行不会双份)。
   * 不写库:专用表仍存纯 IR 产物,缓存签名/复用语义不变;只影响 H3 IR 路径,非 IR 路径零改动。
   */
  private spliceSupplementaryBlocks(irOutput: string, rawPrompt: string): string {
    let result = irOutput;
    const perfMatch = rawPrompt.match(/【表演指令[^\n]*\n[\s\S]*?(?=\n[ \t]*\n)/);
    const perfBlock = perfMatch?.[0]?.trim();
    if (perfBlock && !result.includes(perfBlock.slice(0, 20))) {
      result = `${result}\n\n${perfBlock}`;
    }
    result = this.videoProcessing.appendVideoPromptDirectives(result);
    // 音频业务口径(2026-11-22 复审 MEDIUM-1):IR 改写把源提示词整体替换掉,源提示词里的
    // 中文音频约束随之丢失 → 在出口补挂一份(独立资产,不进 IR 输入 → 缓存零失效)
    result = this.videoProcessing.appendVideoAudioDirective(result);
    this.dbg(
      `[spliceSupplementaryBlocks] 补挂完成 表演质量块=${perfBlock ? '有' : '无(原始提示词无该块)'} ` +
        `最终长度=${result.length}(IR产物=${irOutput.length})`,
    );
    return result;
  }

  private async resolveForSubmitCore(raw: MinimaxH3IrRawInput): Promise<string> {
    const startedAt = Date.now();
    // fixes-20261103-1: 新一轮 IR 执行即清除上一轮的尽力取消标记。旧标记若残留,
    // callContextIrApiLoop 第 1 次 attempt 的 assertNotAborted 会在提交前立即抛
    // 「IR 已中止(片段任务被取消)」,而后端 once 函数内的 delete(各后端分支)在循环
    // 检查之后才执行,永远走不到——该片段此后每次手动重优化都必失败(.stable/backend.log
    // 2026-11-03 12:48:23 cancelJob 置标记后,12:51/12:56 两轮重优化均首轮即中止)。
    // 与 abortEpisode 注释语义对齐:上一轮尽力取消只作用于旧轮询,不影响本次新执行;
    // 本轮内再发生的取消仍由 loop/poll 拍内检查捕获。
    if (raw.episodeId) this.abortedEpisodes.delete(raw.episodeId);
    this.dbg(
      `[resolveForSubmit] 入参 episode=${raw.episodeId || '(无)'} model=${raw.modelId} ` +
        `duration=${raw.duration} ratio=${raw.ratio || '(未传)'} ` +
        `firstFrame=${raw.firstFrameUrl ? '有' : '无'} lastFrame=${raw.lastFrameUrl ? '有' : '无'} ` +
        `refImages=${raw.referenceImageUrls?.length ?? 0} refAudios=${raw.referenceAudioUrls?.length ?? 0} imageUrl兜底=${raw.imageUrl ? '有' : '无'}`,
    );
    // fixes-20261024-1(v3 口径):前端已按 model.supports.context_ir 门控,衍生尾帧走
    // derivativeFirstFrames 字段不进入本入参 → IR 输入即片段基础态(预热/提交天然同源,
    // 缓存签名不含运行时尾帧)。原 deriveIrView/repackIrResult 剥离机制已移除。
    const { modelId, inputs } = this.buildInputs(raw);
    this.dbg(
      `[resolveForSubmit] 组装完成 prompt=${this.preview(inputs.prompt)} ratio=${inputs.ratio || '(adaptive)'} ` +
        `duration=${inputs.duration} imagesSig=${inputs.imagesSig.slice(0, 12)} 参考图=${inputs.imageUrls.length}张 参考音频=${inputs.audioUrls?.length ?? 0}条`,
    );
    inputs.imageUrls.forEach((u, i) => this.dbg(`[resolveForSubmit]   参考图[${i}] role=${inputs.imageRoles[i]} url=${u.slice(0, 80)}`));
    (inputs.audioUrls || []).forEach((u, i) => this.dbg(`[resolveForSubmit]   参考音频[${i}] url=${u.slice(0, 80)}`));

    if (!raw.episodeId) {
      this.emit(
        'warn',
        `[IR] episodeId 缺失(model=${modelId}),做本地优化但不读写专用表`,
      );
      const optimized = await this.callContextIrApi(inputs, modelId, raw.episodeId);
      this.dbg(`[resolveForSubmit] 无表模式完成 用时=${Date.now() - startedAt}ms`);
      return optimized;
    }
    const row = await this.repo.findOne({
      where: { episode_id: raw.episodeId },
    });
    if (row && !raw.forceReprocess) {
      this.dbg(
        `[resolveForSubmit] 表行存在 id=${row.id} ir_processed=${row.ir_processed} backend=${row.ir_backend || 'official'} ` +
          `model=${row.model_variant} duration=${row.duration} ratio=${row.ratio || '(空)'} sig=${row.images_sig.slice(0, 12)} ` +
          `updated_at=${row.updated_at}`,
      );
      const missReasons: string[] = [];
      // 2026-11-10 放宽:缓存复用仅保留结构级两项(提示词快照逐字一致 + 模型同族),
      // 后端/时长/画幅/参考图签名/已优化标志这 5 项参数级判断已去掉,不再导致重跑。
      if (row.prompt_snapshot !== inputs.prompt) {
        // 差异摘要:只说「不一致」无法排障(2026-11-14 build 实测踩坑)——
        // 给出长度与首个分歧点,才能立刻看出是提示词头部(主体清单)还是正文变了
        const diff = describeSnapshotDiff(row.prompt_snapshot, inputs.prompt);
        missReasons.push('prompt_snapshot 与现算不一致');
        this.emit(
          'warn',
          `[IR缓存失效] episode=${raw.episodeId} ${diff.summary} ` +
            `旧快照前段=${diff.oldHead} 现算前段=${diff.newHead}`,
        );
      }
      if (!this.isSameIrModelClass(row.model_variant, modelId)) {
        // 跨族(r2v↔fl2v)才算失效:IR 输入结构、产物格式完全不同,不可复用
        missReasons.push(
          `IR 输入族不同(表=${row.model_variant || '(空)'} 现=${modelId},` +
            `族=${this.irModelClassOf(row.model_variant || '')}/${this.irModelClassOf(modelId)})`,
        );
      } else if (row.model_variant !== modelId) {
        // 同族不同变体:不算失效,但把行内变体更新为当前变体(行始终反映"最近用哪个变体")
        this.dbg(
          `[resolveForSubmit] 表=${row.model_variant} 现=${modelId} 属同一 IR 输入族(${this.irModelClassOf(modelId)}),产物复用不重跑`,
        );
      }
      // 产物非空守卫:去掉 ir_processed 判断后,失败片段(processed_prompt 为空)不能复用 null
      if (!row.processed_prompt) missReasons.push('产物为空(从未成功),需重新优化');
      if (missReasons.length === 0) {
        // 同族换变体复用:把行内变体刷成当前变体(2026-11-07),行始终反映"最近用哪个变体"
        if (row.model_variant !== modelId) {
          const from = row.model_variant;
          // ⚠️ 用 update(只写一列)而非 save(会重读整行+逐列 diff,把并发写的列回滚成旧值:
          // 强制重优化的 ir_processed=false / 在途任务的 pending_task_id / 新产物都可能被回滚);
          // 且失败只告警不外溢——命中缓存本就不该因一次「锦上添花的字段刷新」失败而让整个视频任务报错
          try {
            await this.repo.update(row.id, { model_variant: modelId });
            row.model_variant = modelId;
          } catch (e) {
            this.emit(
              'warn',
              `[IR复用] episode=${raw.episodeId} 行内变体刷新失败(不影响复用): ${(e as Error)?.message || e}`,
            );
          }
          this.emit(
            'log',
            `[IR复用] episode=${raw.episodeId} 同族换变体复用已有产物(表=${from} 现=${modelId},族=${this.irModelClassOf(modelId)}),未重复调用 IR 模型`,
          );
        } else {
          this.emit('log', `[IR复用] episode=${raw.episodeId} 命中已优化结果,跳过 MiniMax 调用`);
        }
        return row.processed_prompt!;
      }
      this.dbg(`[resolveForSubmit] 表行不可用,重新优化: ${missReasons.join('; ')}`);
    } else if (row) {
      this.emit(
        'log',
        `[IR强制重优化] episode=${raw.episodeId} 执行层跳过旧缓存(backend=${row.ir_backend || 'official'}),不复用旧产物`,
      );
    } else {
      this.dbg(`[resolveForSubmit] 表无 episode=${raw.episodeId} 记录,首次优化`);
    }

    // 单飞:同 episode 并发(预热与提交竞态/Bull 重试)共享同一个 Promise
    const key = raw.episodeId;
    let pending = this.inflight.get(key);
    if (pending) {
      this.dbg(`[resolveForSubmit] inflight 命中 episode=${key},并发共享同一 Promise`);
      if (raw.forceReprocess) {
        this.emit(
          'log',
          `[IR强制重优化] episode=${key} 命中在途单飞,复用当前执行,不重复提交`,
        );
      }
    }
    if (!pending) {
      // fixes-20261022-1 task_id 续查:行存在但 ir_processed=false 且快照与本次输入一致、
      // pending_task_id 非空 → 上次 IR 轮询被中止(一键清空/片段取消),MiniMax 云端
      // 任务还在跑且结果已付费,续查旧任务而非重新提交;失效(过期/失败/查询失败)
      // 自动回落正常 POST 路径。
      let resumeTaskId: string | null = null;
      if (
        !raw.forceReprocess &&
        row &&
        !row.ir_processed &&
        row.pending_task_id &&
        // task_id 续查仅 official 后端有意义(skill 后端不落 pending_task_id;
        // 且切换到 skill 后旧 official 在途任务的结果不应被 skill 模式复用)
        resolveIrBackend() === 'official' &&
        (row.ir_backend || 'official') === 'official'
      ) {
        const snapshotMatch =
          row.prompt_snapshot === inputs.prompt &&
          // 同族换变体也算快照一致(2026-11-07):族内 IR 输入逐字节相同,旧在途任务结果可直接续用
          // 2026-11-10 放宽:与缓存复用同口径,去掉时长/画幅/参考图签名比较
          this.isSameIrModelClass(row.model_variant, modelId);
        if (snapshotMatch) {
          resumeTaskId = row.pending_task_id;
        } else {
          // 输入已变,旧任务结果无意义,清 pending 后走重新提交
          void this.repo.update(row.id, { pending_task_id: null }).then(() =>
            this.dbg(`[IR续查] episode=${key} 快照不一致,旧 pending_task_id 已清除(重新提交)`),
          );
        }
      }
      pending = (
        resumeTaskId
          ? this.tryResumePending(resumeTaskId, raw.episodeId, modelId, inputs).then(
              async (resumed) =>
                resumed ?? (await this.callContextIrApi(inputs, modelId, raw.episodeId)),
            )
          : this.callContextIrApi(inputs, modelId, raw.episodeId)
      )
        .then(async (optimized) => {
          await this.upsertRow(raw.episodeId!, modelId, inputs, optimized);
          this.lastErrorByEpisode.delete(key);
          this.attemptsByEpisode.delete(key);
          this.emit(
            'log',
            `[IR完成] episode=${raw.episodeId} 用时=${Date.now() - startedAt}ms 优化后长度=${optimized.length}`,
          );
          this.dbg(`[IR完成] 优化后提示词: ${this.preview(optimized)}`);
          return optimized;
        })
        .catch((e) => {
          // 原始错误进日志,注解后的文案进 status 端点供前端展示(fixes-20261103-2)
          this.lastErrorByEpisode.set(key, this.annotateIrError(e?.message || String(e)));
          // 终态:清重试进度(attempts 只在在途时有意义,status 端点按 inflight 门槛展示)
          this.attemptsByEpisode.delete(key);
          throw e;
        })
        .finally(() => this.inflight.delete(key));
      this.inflight.set(key, pending);
      this.dbg(`[resolveForSubmit] inflight 新建 episode=${key}`);
    }
    return pending;
  }

  /**
   * task_id 续查(fixes-20261022-1):GET 一次旧任务状态——
   * - succeeded 且 prompt 非空 → 返回优化结果(零重新提交);
   * - 仍在 pending → 接续轮询(pollIrTask 共享中止检测);
   * - failed/cancelled/查询失败/空 prompt → 清 pending_task_id 返回 null,调用方回落 POST。
   * 返回 null 表示续查失效(任何情况),不抛错。
   */
  private async tryResumePending(
    taskId: string,
    episodeId: string,
    modelId: string,
    inputs: MinimaxH3IrInputs,
  ): Promise<string | null> {
    // 续查视为新一轮 IR:清除上一轮遗留的单片段取消标记(与 POST 路径同语义)
    this.abortedEpisodes.delete(episodeId);
    // SaaS 模式感知:有会员上下文时用该会员自备的 MINIMAX_API_KEY(严格自备)
    const key = getMemberEnvValue('MINIMAX_API_KEY').trim();
    const base = (process.env.MINIMAX_API_BASE || 'https://api.minimax.cn').replace(/\/+$/, '');
    try {
      const data = await this.httpJson(`${base}/v2/query/video_generation/${taskId}`, {
        method: 'GET',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
      });
      const task = data?.task || {};
      if (task.status === 'succeeded') {
        const optimized = (task.content?.prompt || '').toString().trim();
        if (optimized) {
          // 音频业务口径(2026-11-22 复审 HIGH-4:official 路径此前零校验)
          const audio = this.applyAudioProtocol(optimized, episodeId);
          if (audio.invalid) {
            throw new ModelException(
              `Context-IR 续查音频口径校验失败: ${audio.invalid}`,
              IR_AUDIO_PROTOCOL_INVALID,
              400,
              false,
              { unrecoverable: true },
            );
          }
          this.emit(
            'log',
            `[IR续查] 命中 episode=${episodeId} task_id=${taskId} 直接复用(零重新提交) 优化后长度=${audio.text.length}`,
          );
          this.dbg(`[IR续查] 复用提示词: ${this.preview(audio.text)}`);
          return audio.text;
        }
        this.emit('warn', `[IR续查] 失效 episode=${episodeId} 任务 succeeded 但 prompt 为空,回落重新提交`);
      } else if (task.status === 'failed' || task.status === 'cancelled') {
        this.emit('warn', `[IR续查] 失效 episode=${episodeId} 云端任务${task.status},回落重新提交`);
      } else {
        this.emit(
          'log',
          `[IR续查] episode=${episodeId} task_id=${taskId} 仍在处理中(status=${task.status || '(未知)'}),接续轮询`,
        );
        // 续查轮询同样计入 MiniMax 任务并发,经同一云端闸门(与 POST 路径同源,防绕过)
        const epochAtStart = MinimaxH3IrService.clearEpoch;
        const pendingSlot = this.acquireIrServiceSlot();
        if (pendingSlot) await pendingSlot;
        try {
          return await this.pollIrTask(taskId, episodeId, epochAtStart);
        } finally {
          this.releaseIrServiceSlot();
        }
      }
    } catch (e) {
      this.emit(
        'warn',
        `[IR续查] 失效 episode=${episodeId} 查询失败(task 不存在/过期/网络): ${e?.message || e},回落重新提交`,
      );
    }
    await this.clearPendingTaskId(episodeId);
    return null;
  }

  /** 清除表行的 pending_task_id(续查失效后;行不存在静默跳过) */
  private async clearPendingTaskId(episodeId: string): Promise<void> {
    try {
      const row = await this.repo.findOne({ where: { episode_id: episodeId } });
      if (row && row.pending_task_id) {
        row.pending_task_id = null;
        await this.repo.save(row);
      }
    } catch {
      /* 清理失败无害:下次续查仍会按快照比对+查询失败自愈 */
    }
  }

  /** POST 后立即写 pending_task_id(带完整快照作为续查基准;行不存在时创建占位行) */
  private async savePendingTaskId(
    episodeId: string,
    modelId: string,
    inputs: MinimaxH3IrInputs,
    taskId: string,
  ): Promise<void> {
    try {
      const existing = await this.repo.findOne({ where: { episode_id: episodeId } });
      const row = existing || this.repo.create({ episode_id: episodeId });
      row.model_variant = modelId;
      row.ir_backend = 'official';
      row.prompt_snapshot = inputs.prompt;
      row.duration = inputs.duration;
      row.ratio = inputs.ratio || '';
      row.images_sig = inputs.imagesSig;
      row.pending_task_id = taskId;
      await this.repo.save(row);
      this.dbg(`[IR提交] episode=${episodeId} pending_task_id 已落表(${taskId}),轮询中止可续查`);
    } catch (e) {
      this.emit('warn', `[IR提交] pending_task_id 落表失败 episode=${episodeId}: ${e?.message || e}(不影响轮询)`);
    }
  }

  /**
   * 预热端点调用:返回状态而不阻塞。
   * skipped=非 H3 模型/无 Key;cached=已优化且快照一致;processing=已在后台优化。
   */
  async preprocessEpisode(raw: MinimaxH3IrRawInput): Promise<
    'skipped' | 'cached' | 'processing'
  > {
    this.dbg(
      `[preprocessEpisode] 入参 episode=${raw.episodeId} model=${raw.modelId} duration=${raw.duration} ratio=${raw.ratio || '(未传)'}`,
    );
    if (!this.isH3IrModel(raw.modelId)) {
      this.dbg(`[preprocessEpisode] → skipped(model=${raw.modelId} 非 H3 IR 模型或无 MINIMAX_API_KEY)`);
      return 'skipped';
    }
    // fixes-20261024-1(v3 口径):预热 body 即片段基础态(前端门控,尾帧在 derivativeFirstFrames
    // 字段中不进入本入参) → 无需剥离,与提交路径 buildInputs 现算天然同源
    const { modelId, inputs } = this.buildInputs(raw);
    if (raw.episodeId && !raw.forceReprocess) {
      const row = await this.repo.findOne({
        where: { episode_id: raw.episodeId },
      });
      const rowProcessed = row ? row.ir_processed : undefined;
      if (this.isRowUsable(row, modelId, inputs)) {
        // 同族换变体命中缓存:把行内变体更新为当前变体(2026-11-07)——
        // 行始终反映「该产物最近被哪个变体复用」,IR 详情弹窗显示的模型才是当前模型。
        // ⚠️ 用 update(只写一列)而非 save(见 resolveForSubmitCore 同处注释:save 会重读整行
        // 并把并发写的列回滚成旧值);失败只告警,不影响本次 cached 判定。
        if (row && row.model_variant !== modelId) {
          const from = row.model_variant;
          try {
            await this.repo.update(row.id, { model_variant: modelId });
            row.model_variant = modelId;
          } catch (e) {
            this.emit(
              'warn',
              `[IR复用] episode=${raw.episodeId} 行内变体刷新失败(不影响复用): ${(e as Error)?.message || e}`,
            );
          }
          this.emit(
            'log',
            `[IR复用] episode=${raw.episodeId} 同族换变体复用已有产物(表=${from} 现=${modelId},族=${this.irModelClassOf(modelId)}),未重复调用 IR 模型`,
          );
        }
        this.dbg(`[preprocessEpisode] → cached(episode=${raw.episodeId} 已优化且快照一致)`);
        return 'cached';
      }
      this.dbg(`[preprocessEpisode] 表行不可用或不存在(ir_processed=${rowProcessed}),后台优化`);
    } else if (raw.episodeId) {
      // 强制重跑先把旧成功标记失效:若受理后后端重启,status 不得把旧 ir_processed=true
      // 误报成本轮成功。旧 processed_prompt 保留供详情对照,但不再作为可复用缓存。
      const row = await this.repo.findOne({ where: { episode_id: raw.episodeId } });
      if (row?.ir_processed) {
        row.ir_processed = false;
        await this.repo.save(row);
      }
      this.emit(
        'log',
        `[IR强制重优化] episode=${raw.episodeId} preprocess 跳过 cached 判定,旧成功标记已失效,按当前完整参数重新执行`,
      );
    }
    this.warmUp(raw);
    this.dbg(`[preprocessEpisode] → processing(后台优化中,不阻塞响应)`);
    return 'processing';
  }

  /** 批量预热用:不 await 结果,异常内部消化(视频任务提交时会兜底重新优化) */
  warmUp(raw: MinimaxH3IrRawInput): void {
    void this.resolveForSubmit(raw).catch((e) =>
      this.emit(
        'warn',
        `warmUp 失败(忽略,视频任务将兜底处理): episode=${raw.episodeId || '(无)'} ${e?.message || e}`,
      ),
    );
  }

  /**
   * 片段提示词修改时重置:ir_processed=false,下次生成重新走 IR。
   * 行不存在时静默返回(首次生成时自然建表)。
   * reprocess=true 时(任务历史「重新IR优化」)重置后立即触发重新优化:
   * 走 preprocessEpisode(内部 buildInputs 自算入参,与批量预热同语义,结果写表)。
   */
  async resetByEpisode(episodeId: string, reprocessModelId?: string): Promise<void> {
    const row = await this.repo.findOne({ where: { episode_id: episodeId } });
    if (row && row.ir_processed) {
      row.ir_processed = false;
      await this.repo.save(row);
      this.emit('log', `[IR重置] episode=${episodeId} ir_processed: true→false,下次生成将重新优化`);
    } else if (!row) {
      this.dbg(`[resetByEpisode] episode=${episodeId} 无表行(首次生成尚未优化),无需重置`);
    }
    if (reprocessModelId) {
      this.emit('log', `[IR重置] episode=${episodeId} 收到重优化请求,后台执行`);
      // 复用预热路径:内部按当前片段状态 buildInputs(快照/参考图/时长画幅自算),
      // 重置后行已不可用 → 触发实际重优化,结果落表
      void this.preprocessEpisode({
        episodeId,
        modelId: reprocessModelId,
        videoPrompt: row?.prompt_snapshot || '',
      }).catch((e) =>
        this.emit('warn', `[IR重置] episode=${episodeId} 重优化触发失败: ${e?.message || e}`),
      );
    }
  }

  /**
   * 查询片段 IR 缓存行(任务历史「IR优化详情」弹窗):
   * 返回原始提示词快照 / IR 优化后提示词 / 状态 / 后端 / 时长画幅,供对比展示。
   *
   * `referenceImageUrls` = 该产物的**权威图集**(IR 实际输入的参考图 URL 序列,
   * 即产物里 `<Picture N>` 的真实指向)。前端此前用「按当前状态现算」的图集做
   * 图片N↔参考图对照,一旦产物生成后开关/资产变动就会整体错位一位
   * (2026-11-23 复审:「首帧进 IR」开关切前切后编号不同)→ 改为以后端落库的图集为准。
   */
  async getIrDetail(episodeId: string): Promise<{
    originalPrompt: string | null;
    processedPrompt: string | null;
    irProcessed: boolean;
    backend: string;
    modelVariant: string;
    duration: number;
    ratio: string;
    referenceImageUrls: string[];
    createdAt: string;
    updatedAt: string;
  } | null> {
    const row = await this.repo.findOne({ where: { episode_id: episodeId } });
    if (!row) return null;
    return {
      originalPrompt: row.prompt_snapshot,
      processedPrompt: row.processed_prompt,
      irProcessed: row.ir_processed,
      backend: row.ir_backend,
      modelVariant: row.model_variant,
      duration: row.duration,
      ratio: row.ratio,
      referenceImageUrls: parseRefImageUrls(row.reference_image_urls),
      createdAt: (row as any).created_at?.toISOString?.() || '',
      updatedAt: (row as any).updated_at?.toISOString?.() || '',
    };
  }

  /**
   * 推导变体所属的 IR 输入族(权威口径:workflow 模板标志,与 buildInputs 同源)。
   * 变体已下架 / 无 workflow / 模板文件缺失 → 'unknown'(保守:调用方退回精确 id 比较)。
   */
  private irModelClassOf(modelId: string): IrModelClass {
    if (!modelId) return 'unknown';
    try {
      const variant = this.modelConfig.findVariant(modelId);
      const workflowKey = variant?.workflow;
      if (!workflowKey) return 'unknown';
      return irModelClassFromTemplate(loadWorkflowTemplate(workflowKey));
    } catch (e) {
      this.dbg(`[IR族判定] 变体 ${modelId} 族推导失败: ${(e as Error)?.message || e}`);
      return 'unknown';
    }
  }

  /**
   * 两个变体是否属同一 IR 输入族(同族 ⇒ IR 输入逐字节相同 ⇒ 产物可互相复用)。
   *
   * 2026-11-07 新增:此前按精确变体 id 比较 model_variant,换视频模型(哪怕只是
   * r2v → r2v-accel 这类同族变体)必然判缓存失效 → 每片段真实重跑一次付费 IR。
   *
   * 保守口径:
   * - 变体 id 完全相同 → 同族(快路径,零额外开销);
   * - 任一侧族为 'unknown'(变体下架 / 模板缺失)→ 判不同 → 走重跑(宁可多跑一次,不误复用);
   * - 否则按族相等判定。
   */
  private isSameIrModelClass(
    storedModelId: string | null | undefined,
    currentModelId: string,
  ): boolean {
    if (!storedModelId) return false;
    if (storedModelId === currentModelId) return true;
    const storedClass = this.irModelClassOf(storedModelId);
    const currentClass = this.irModelClassOf(currentModelId);
    if (storedClass === 'unknown' || currentClass === 'unknown') return false;
    return storedClass === currentClass;
  }

  /** 行可用条件(2026-11-10 放宽):仅保留结构级两项——提示词快照逐字一致 + 模型同族。
   * 后端/时长/画幅/参考图签名/已优化标志这 5 项参数级判断已去掉;产物非空是复用前提
   * (去掉 ir_processed 后,失败片段 processed_prompt 为空,不能复用 null)。 */
  /**
   * IR 缓存权威判定(只读,不触发 IR、不写表)
   *
   * 2026-11-14 根治:此前「是否要重做 IR」有两套口径——
   *   ① 前端 irPrewarmSignature(前端提示词 + 时长/画幅/参考图 URL)
   *   ② 后端 isRowUsable(后端**组装后**的提示词快照 + IR 输入族)
   * 两口径不一致时(前端模板/后端反AI后缀/标签转换任一侧变动),
   * 前端会认为「本会话已用相同入参跑过 IR」而跳过并行预热,
   * 后端却判定快照失效 → IR 退化成**视频提交内串行同步执行**(每段阻塞 2~3 分钟)。
   * build 环境 2026-11-14 实测:前端重建把主体清单从简版升级成完整版(含 <Picture N> 绑定),
   * 17 个片段的 IR 快照全量失效,批量生成视频时逐段重做。
   *
   * 本方法把判定收敛到后端唯一权威:前端先用它问「缓存还有效吗」,
   * 有效才跳过预热,无效才并行预热 —— 不再由前端猜。
   */
  async checkIrCache(raw: MinimaxH3IrRawInput): Promise<IrCacheCheckResult> {
    if (!raw.episodeId) {
      return { status: 'absent', reason: 'episodeId 缺失,无法查缓存' };
    }
    // 非 H3 / 未配置 IR 后端的模型:与 preprocessEpisode 同一口径(直接跳过,不判失效)
    if (!this.isH3IrModel(raw.modelId)) {
      return { status: 'absent', reason: '当前模型不支持 IR,无需优化' };
    }
    let modelId: string;
    let inputs: MinimaxH3IrInputs;
    try {
      ({ modelId, inputs } = this.buildInputs(raw));
    } catch (e) {
      // 变体未配置工作流模板等:返回「需要重做」而不是抛 500
      return {
        status: 'stale',
        reason: `IR 入参组装失败:${(e as Error)?.message || e}`,
      };
    }
    const row = await this.repo.findOne({ where: { episode_id: raw.episodeId } });
    if (!row) {
      return { status: 'absent', reason: '尚无 IR 记录' };
    }
    if (!row.processed_prompt) {
      return { status: 'stale', reason: 'IR 产物为空(从未成功),需重新优化' };
    }
    if (row.prompt_snapshot !== inputs.prompt) {
      const diff = describeSnapshotDiff(row.prompt_snapshot, inputs.prompt);
      return {
        status: 'stale',
        reason: '提示词已变更,缓存产物与当前提示词不一致',
        diff,
      };
    }
    if (!this.isSameIrModelClass(row.model_variant, modelId)) {
      return {
        status: 'stale',
        reason: `IR 输入族不同(表=${row.model_variant || '(空)'} 现=${modelId})`,
      };
    }
    return { status: 'cached', reason: '缓存命中' };
  }

  /**
   * 批量缓存判定(只读,不触发 IR、不写表、不建任务)
   *
   * 批量生成视频前前端需要知道「哪些片段的 IR 需要重做」——
   * 逐片段调 checkOnly 会撞全局 100 次/分钟限流(17 段批量 = 17 次额外请求,
   * 加上预热/提交/轮询极易超限 → 429 → 前端静默降级回旧口径 → 老问题复发),
   * 故提供批量接口:一次请求问完所有片段。
   */
  async checkIrCacheBatch(
    items: MinimaxH3IrRawInput[],
  ): Promise<Array<IrCacheCheckResult & { episodeId: string }>> {
    const list = (items || []).slice(0, 200);
    const results: Array<IrCacheCheckResult & { episodeId: string }> = [];
    for (const raw of list) {
      try {
        const res = await this.checkIrCache(raw);
        results.push({ episodeId: raw.episodeId || '', ...res });
      } catch (e) {
        results.push({
          episodeId: raw.episodeId || '',
          status: 'stale',
          reason: `缓存判定异常:${(e as Error)?.message || e}`,
        });
      }
    }
    return results;
  }

  private isRowUsable(
    row: MinimaxH3PromptCacheEntity | null | undefined,
    modelId: string,
    inputs: MinimaxH3IrInputs,
  ): row is MinimaxH3PromptCacheEntity {
    return (
      !!row &&
      !!row.processed_prompt &&
      row.prompt_snapshot === inputs.prompt &&
      // 模型维度按「IR 输入族」判(2026-11-07):同族变体(r2v/r2v-accel/r2v-turbo…)IR 输入相同,产物可复用
      this.isSameIrModelClass(row.model_variant, modelId)
    );
  }

  /** 追加反AI后缀(幂等)后组装 IR 输入;模板键判定与适配器同源(loadWorkflowTemplate) */
  private buildInputs(raw: MinimaxH3IrRawInput): {
    modelId: string;
    inputs: MinimaxH3IrInputs;
  } {
    const variant = this.modelConfig.findVariant(raw.modelId);
    if (!variant?.workflow) {
      throw new Error(`ComfyUI 变体 ${raw.modelId} 未配置工作流模板`);
    }
    const template = loadWorkflowTemplate(variant.workflow);
    const isFl2v = !!template['load_first'];
    const isR2v = !!template['r2v'];
    const withDirectives =
      this.videoProcessing.appendVideoPromptDirectives(raw.videoPrompt);
    const inputs = assembleMinimaxH3IrInputs({
      isFl2v,
      isR2v,
      prompt: withDirectives,
      duration: raw.duration,
      ratio: raw.ratio,
      firstFrameUrl: raw.firstFrameUrl,
      lastFrameUrl: raw.lastFrameUrl,
      referenceImageUrls: raw.referenceImageUrls,
      imageUrl: raw.imageUrl,
      // 与 adapter 同口径:只有 r2v 模板挂 ref_audios;首尾帧/文生视频即使请求里
      // 带了音频也不进 IR 输入,避免生成无效 <Audio N> 引用。
      referenceAudioUrls: isR2v ? raw.referenceAudioUrls : undefined,
    });
    const rawRefCount = (raw.referenceImageUrls || []).filter(Boolean).length;
    if (isR2v && rawRefCount > inputs.imageUrls.length) {
      this.emit(
        'warn',
        `[IR组装] episode=${raw.episodeId || '(无)'} 参考图 ${rawRefCount} 张超过 MiniMax IR 上限 ${inputs.imageUrls.length} 张已截取(截断仅影响 IR 上下文,ComfyUI 生成仍用全量参考图)`,
      );
    }
    return { modelId: raw.modelId, inputs };
  }

  /**
   * 导出指定片段的 IR 行(2026-11-06,供工作流导出/导入携带 IR 优化内容)
   *
   * 导出内容不只含 processed_prompt,还含**重建 IR 输入所需的全部要素**:
   * 参考图 URL 序列(转存后 URL 会变,须由导入侧按新 URL 重算 images_sig)、
   * 提示词快照(导入时角色/场景 id 被重映射 → prompt 变 → 快照须重算)、
   * 时长/画幅/变体/后端(行可用性校验的其余维度)。
   *
   * @param episodeIds 前端片段 id 列表(IR 表 episode_id 即前端片段 id)
   */
  async exportRowsByEpisodeIds(episodeIds: string[]): Promise<IrExportRow[]> {
    const ids = (episodeIds || []).filter(Boolean).slice(0, 500);
    if (ids.length === 0) return [];
    const rows = await this.repo.find({ where: { episode_id: In(ids) } });
    return rows.map((row) => ({
      episodeId: row.episode_id,
      modelVariant: row.model_variant,
      promptSnapshot: row.prompt_snapshot,
      processedPrompt: row.processed_prompt,
      irProcessed: row.ir_processed,
      duration: row.duration,
      ratio: row.ratio || '',
      imagesSig: row.images_sig,
      irBackend: row.ir_backend || 'official',
      // 参考图 URL 序列:导入侧据此按新 URL 重算 images_sig
      referenceImageUrls: parseRefImageUrls(row.reference_image_urls),
    }));
  }

  /**
   * 导入 IR 行(2026-11-06)
   *
   * 写入前按**导入后的新状态**重算行可用性所需的两个快照:
   * - images_sig:依赖参考图 URL(导入时图片被转存 → URL 变 → 哈希必变);
   * - prompt_snapshot:依赖片段提示词(导入时角色/场景 id 被重映射 → prompt 变),
   *   且含反AI后缀与标签转换([图片N]→<Picture N>)。
   *
   * ⚠️ 重算**必须复用 assembleMinimaxH3IrInputs**(唯一权威口径):
   * 手写重算极易漂移——2026-11-06 初版即踩两坑:
   *   ① role 硬编码 'reference_image' → fl2v 变体(roles=first_frame/last_frame)签名必错;
   *   ② 漏了标签转换 → prompt 快照与生成时不一致。
   * 故此处按模板判定 isFl2v/isR2v 后直接调权威函数,不做任何手写拼接。
   *
   * 优雅降级(方案 C):重算所需数据缺失(参考图 URL 未随行带出/后端不同/
   * 变体缺失/片段提示词缺失)时,行以 ir_processed=false 落库并保留 processed_prompt
   * 供查看,不抛错、不阻断导入;下次生成自动重跑 IR。
   */
  async importRows(rows: IrImportRow[]): Promise<{ imported: number; degraded: number }> {
    // 入参防御:非数组直接当空(避免 controller 传对象/字符串时 TypeError → 500)
    const arr = Array.isArray(rows) ? rows : [];
    // 条数上限:单项目片段数有限,防超大 body 打爆内存/DB(与 export 的 2000 上限对齐)
    const list = arr.filter((r) => !!r?.episodeId).slice(0, 2000);
    if (list.length === 0) return { imported: 0, degraded: 0 };
    let imported = 0;
    let degraded = 0;
    for (const r of list) {
      const backendOk = (r.irBackend || 'official') === resolveIrBackend();
      let promptSnapshot = '';
      let imagesSig = '';
      let urls: string[] = [];
      let duration = Number(r.duration) || 5;
      let ratio = r.ratio || '';
      let canRecompute = false;
      // 权威重算:与生成路径同一函数(buildInputs 的等价调用)
      if (backendOk && !!r.modelVariant && !!r.videoPrompt) {
        try {
          const variant = this.modelConfig.findVariant(r.modelVariant);
          const template = variant?.workflow
            ? loadWorkflowTemplate(variant.workflow)
            : undefined;
          if (template) {
            const isFl2v = !!template['load_first'];
            const isR2v = !!template['r2v'];
            const inputs = assembleMinimaxH3IrInputs({
              isFl2v,
              isR2v,
              prompt: this.videoProcessing.appendVideoPromptDirectives(
                r.videoPrompt || '',
              ),
              duration: r.duration,
              ratio: r.ratio,
              firstFrameUrl: r.firstFrameUrl,
              lastFrameUrl: r.lastFrameUrl,
              referenceImageUrls: r.referenceImageUrls,
              imageUrl: r.imageUrl,
            });
            promptSnapshot = inputs.prompt;
            imagesSig = inputs.imagesSig;
            urls = inputs.imageUrls;
            // duration/ratio 也用权威重算值(与生成路径 upsertRow 落库口径一致):
            // 生成时落库的是 inputs.duration/inputs.ratio(已夹取/已按画幅决策),
            // 导入若落客户端传来的原值,可能与生成时的现算值不同 → 行不可用。
            duration = inputs.duration;
            ratio = inputs.ratio || '';
            canRecompute = true;
          }
        } catch (e) {
          this.emit(
            'warn',
            `[IR导入] 权威重算失败(该行降级): episode=${r.episodeId} ${e?.message || e}`,
          );
        }
      }
      // 写入(2026-11-06 审阅修复):并发导入同一 episodeId 时,先 findOne 再 save
      // 会双双 create → 撞唯一索引 idx_minimaxh3_prompt_cache_episode → 23505 → 整个请求 500。
      // 这里捕获唯一冲突后**重查再更新**(保留既有行的 id/created_at 语义;
      // repo.upsert 在冲突时会重新分配 id,虽无害但与既有 findOne+save 行为不一致)。
      const row = {
        episode_id: r.episodeId,
        model_variant: r.modelVariant || '',
        ir_backend: r.irBackend || resolveIrBackend(),
        prompt_snapshot: promptSnapshot || r.promptSnapshot || '',
        processed_prompt: r.processedPrompt || null,
        duration,
        ratio,
        images_sig: imagesSig || r.imagesSig || '',
        // 参考图 URL 序列随行落库:下次再导出/导入时据此按新 URL 重算 sig
        reference_image_urls: JSON.stringify(
          urls.length > 0 ? urls : (r.referenceImageUrls || []).filter(Boolean),
        ),
        // 重算成功 → 真正可用(命中缓存,省一次 IR 调用);否则降级为失效态(保留产物供查看)
        ir_processed: canRecompute,
        pending_task_id: null,
      };
      try {
        const existing = await this.repo.findOne({
          where: { episode_id: r.episodeId },
        });
        const entity = existing || this.repo.create({ episode_id: r.episodeId });
        Object.assign(entity, row);
        await this.repo.save(entity);
      } catch (e) {
        if (!isUniqueConstraintError(e)) throw e;
        // 并发撞唯一索引:重查后更新(对方已建行)
        const existing = await this.repo.findOne({
          where: { episode_id: r.episodeId },
        });
        if (!existing) throw e;
        Object.assign(existing, row);
        await this.repo.save(existing);
      }
      if (canRecompute) imported += 1;
      else degraded += 1;
    }
    this.emit(
      'log',
      `[IR导入] 写入 ${list.length} 行:可用 ${imported} / 降级(保留产物待重跑) ${degraded}`,
    );
    return { imported, degraded };
  }

  /** 优化成功后 upsert 专用表(episode_id 唯一,重复写覆盖) */
  private async upsertRow(
    episodeId: string,
    modelId: string,
    inputs: MinimaxH3IrInputs,
    optimized: string,
  ): Promise<void> {
    const existing = await this.repo.findOne({ where: { episode_id: episodeId } });
    const row = existing || this.repo.create({ episode_id: episodeId });
    row.model_variant = modelId;
    row.ir_backend = resolveIrBackend();
    row.prompt_snapshot = inputs.prompt;
    row.processed_prompt = optimized;
    row.ir_processed = true;
    // 参考图 URL 序列随行落库(2026-11-06):导出/导入时据此按新 URL 重算 images_sig,
    // 使导入的 IR 行真正可命中缓存(否则哈希不匹配 → 行看似已优化实则失效)
    row.reference_image_urls = JSON.stringify(inputs.imageUrls || []);
    row.duration = inputs.duration;
    row.ratio = inputs.ratio || '';
    row.images_sig = inputs.imagesSig;
    // 终态:清 pending_task_id(任务已完成入表,不再可续查)
    row.pending_task_id = null;
    await this.repo.save(row);
    this.dbg(
      `[upsertRow] episode=${episodeId} 已写入 id=${row.id} ir_processed=true backend=${resolveIrBackend()} ` +
        `snapshot=${this.preview(inputs.prompt, 60)} duration=${inputs.duration} ratio=${inputs.ratio || '(空)'} sig=${inputs.imagesSig.slice(0, 12)}`,
    );
  }

  /**
   * 提交任务 + 轮询结果(含自动重试,最多 IR_MAX_RETRY_TIMES 次)。
   * 每次 attempt 重新 POST 一个新 IR 任务——MiniMax 侧 failed/cancelled 是终态,
   * 重试无意义,必须重新提交。失败是否可重试见 isIrRetryable。
   */
  private async callContextIrApi(
    inputs: MinimaxH3IrInputs,
    modelId?: string,
    episodeId?: string,
  ): Promise<string> {
    const epochAtStart = MinimaxH3IrService.clearEpoch;
    // IR 服务并发闸门(2026-11-23):**全部后端生效**(此前只约束 official)。
    //   - official:MiniMax 把「提交 POST + 轮询查询」都计入账户级在途任务数,
    //     信号量必须覆盖「提交+轮询」整个生命周期(429 治理);
    //   - skill / openh3:整次改写调用本地模型/GPU,同样必须限并发 ——
    //     批量生成视频时几十个片段的 IR 一次性全提交会把本地模型打爆(排队/OOM/超时全灭),
    //     用户 2026-11-23 指令:ENV 配并发数(默认 5),超出的进入本进程 FIFO 队列。
    const pendingSlot = this.acquireIrServiceSlot();
    if (pendingSlot) await pendingSlot;
    try {
      return await this.callContextIrApiLoop(inputs, modelId, episodeId, epochAtStart);
    } finally {
      this.releaseIrServiceSlot();
    }
  }

  /** 原提交+轮询+重试循环(被 callContextIrApi 的闸门包裹) */
  private async callContextIrApiLoop(
    inputs: MinimaxH3IrInputs,
    modelId?: string,
    episodeId?: string,
    epochAtStart: number = MinimaxH3IrService.clearEpoch,
  ): Promise<string> {
    const maxAttempts = IR_MAX_RETRY_TIMES;
    let lastError: Error | null = null;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      if (episodeId) this.attemptsByEpisode.set(episodeId, attempt);
      // 唤醒后首拍中止检查:排队期间一键清空/片段取消即不再提交(与轮询拍内检查同语义)
      this.assertNotAborted(episodeId, epochAtStart);
      if (attempt > 1) {
        // 中止标记优先于重试:一键清空/片段取消后不再重新提交(与轮询拍内的检查同语义)
        if (MinimaxH3IrService.clearEpoch !== epochAtStart) {
          throw new Error('IR 已中止(视频队列被一键清空)');
        }
        if (episodeId && this.abortedEpisodes.has(episodeId)) {
          throw new Error('IR 已中止(片段任务被取消)');
        }
        const delayMs = IR_RETRY_DELAY_BASE_MS * Math.pow(2, attempt - 2);
        this.emit(
          'warn',
          `[IR重试] episode=${episodeId || '(无)'} 第${attempt}/${maxAttempts}次 ` +
            `${delayMs}ms 后重新提交 上次原因=${lastError?.message}`,
        );
        await new Promise((r) => setTimeout(r, delayMs));
      }
      try {
        if (resolveIrBackend() === 'skill') {
          return await this.callSkillRewriteOnce(inputs, modelId, episodeId);
        }
        if (resolveIrBackend() === 'openh3') {
          return await this.callOpenH3Once(inputs, modelId, episodeId, attempt, maxAttempts);
        }
        return await this.callContextIrApiOnce(inputs, modelId, episodeId);
      } catch (e) {
        lastError = e as Error;
        const retryable = this.isIrRetryable(lastError);
        if (!retryable || attempt === maxAttempts) {
          // 终态失败:错误带重试次数后缀,前端 IR 条目据此展示「已自动重试N次」
          const suffix =
            attempt > 1 ? `(已自动重试${attempt - 1}次)` : '';
          if (
            lastError instanceof ModelException &&
            (lastError.code === OPENH3_DIRECT_OUTPUT_VALIDATION_FAILED ||
              lastError.details?.unrecoverable === true)
          ) {
            // direct 校验已按预算重采样仍失败 / 参考图全不可达 / 上下文预算不足:
            // 给公共队列一个通用、结构化的终止信号。
            // 仅这几类厂商错误标记,网络/UNKNOWN/其他后端绝不附带 unrecoverable。
            throw new ModelException(
              `${lastError.message}${suffix}`,
              lastError.code,
              lastError.statusCode,
              false,
              {
                ...lastError.details,
                unrecoverable: true,
                attempts: attempt,
                maxAttempts,
              },
            );
          }
          throw new Error(`${lastError.message}${suffix}`);
        }
        this.emit(
          'warn',
          `[IR重试] episode=${episodeId || '(无)'} 第${attempt}次失败(可重试): ${lastError.message}`,
        );
      }
    }
    throw lastError!;
  }

  /**
   * fixes-20261103-2: IR 错误面向用户的「原因+建议」注解。
   * 原始错误(英文/内部口径)只写进日志;经 status 端点透传给任务面板/优化详情弹窗的
   * 文案在此追加口语化说明与处理意见,用户看到失败即知道发生了什么、下一步做什么。
   * 只追加不改写前缀——isIrRetryable 的 startsWith('IR 已中止') 与 ai-job.processor 的
   * /Context-IR|IR 已中止/i 判定均依赖原始前缀,必须保持命中。
   */
  private annotateIrError(message: string): string {
    const m = (message || '').trim();
    if (!m) return m;
    // 规则按特异性降序:更具体的模式在前,避免被宽泛规则抢先匹配
    const rules: Array<[RegExp, string]> = [
      [/^IR 已中止\(视频队列被一键清空\)/,
        '原因:你执行了停止/清空批量生成,队列里未完成的 IR 优化被一并中止|建议:重新点击「重新 IR 优化」即可,片段其它数据不受影响'],
      [/^IR 已中止\(片段任务被取消\)/,
        '原因:该片段的视频任务被取消,进行中的 IR 优化被一并中止|建议:重新点击「重新 IR 优化」'],
      [/^HTTP\s+429|rate.?limit/i,
        '原因:IR 服务商限流(同时处理的任务数达到上限)|建议:稍后重试;避免同时提交过多片段的优化'],
      [/^HTTP\s+401|^HTTP\s+403/i,
        '原因:IR 服务商鉴权失败(API Key 无效或没有权限)|建议:联系管理员检查后端 MINIMAX_API_KEY 配置'],
      [/Context-IR 任务cancelled/,
        '原因:IR 服务商侧的任务被取消|建议:重新点击「重新 IR 优化」'],
      [/Context-IR 任务failed/,
        '原因:IR 服务商侧处理失败(内容审核拒绝/参数无效等)|建议:调整提示词或减少参考图后重试;多次失败请联系管理员查服务商控制台任务详情'],
      [/Context-IR 轮询超时/,
        '原因:IR 服务商处理超时,结果未能及时返回|建议:重新点击「重新 IR 优化」'],
      [/Context-IR 返回空 prompt/,
        '原因:IR 服务商返回了空的优化结果(响应异常)|建议:重新点击「重新 IR 优化」'],
      [/Context-IR 未返回任务 ID/,
        '原因:IR 服务商接口响应异常(未给任务 ID)|建议:查看后端日志 [IR提交] 响应原文,联系管理员排查后重试'],
      [/^Skill 改写输出校验失败/,
        '原因:本地改写后端产出的提示词未通过质量校验(台词丢失/格式不符等)|建议:重试(每次会重新生成),多次失败请联系管理员检查 IR 后端'],
      [/openh3 direct 输出校验失败/,
        '原因:IR 改写模型产出的提示词未通过台词逐字/格式校验|建议:重试(每次重新采样),多次失败请联系管理员检查 IR 后端'],
      [/^openh3 参考图全部不可达/,
        '原因:该片段的全部参考图地址都已失效(生成它们的 ComfyUI 托管实例被回收,平台侧已取不到字节)|建议:重新生成角色的多视图/形象照与场景图,再点「重新 IR 优化」'],
      [/^openh3 参考图不可达/,
        '原因:参考图地址已失效(生成它的 ComfyUI 托管实例被回收,平台侧已取不到字节)|建议:重新生成该角色的多视图/形象照,再点「重新 IR 优化」'],
      [/上下文预算不足/,
        '原因:提示词与参考图合计超出 IR 模型上下文上限|建议:减少参考图数量,或让管理员上调 vLLM --max-model-len'],
      [/max_model_len|maximum context length/i,
        '原因:提示词与参考图合计超出 IR 模型上下文上限(上游 400)|建议:减少参考图数量,或让管理员上调 vLLM --max-model-len'],
      [/角色参考图绑定错误/,
        '原因:IR 改写模型把角色的参考图编号绑定错了(面部/服装图错位或丢失,出片人物会不像本人)|建议:点『重新 IR 优化』重采样(每次会重新生成);多次失败请联系管理员检查 IR 后端'],
      [/牌面事实漂移|源视觉语义冲突/,
        '原因:IR 改写模型改动了源提示词里的画面事实(牌面点数/花色,或提前露出牌面)|建议:点『重新 IR 优化』重采样(每次会重新生成)'],
      [/openh3 后端未配置/,
        '原因:IR 后端环境变量未配置|建议:联系管理员配置 MINIMAXH3_IR_OPENH3_URL 后重试'],
      [/首尾帧上传失败|参考图全部上传失败/,
        '原因:IR 服务器无法拉取参考图(地址不可达或已过期)|建议:重新上传角色/场景图后再优化'],
      [/^HTTP\s+5/,
        '原因:IR 服务商服务端错误|建议:稍后重试'],
      [/^HTTP\s+4/,
        '原因:请求被 IR 服务商拒绝(参数超限/内容审核等)|建议:减少参考图数量或调整提示词后重试'],
      [/网络|timeout|timed out|ECONNRESET|ETIMEDOUT|failed to fetch/i,
        '原因:网络瞬断或超时|建议:稍后重试'],
    ];
    for (const [re, note] of rules) {
      if (re.test(m)) return `${m}｜${note}`;
    }
    // 兜底:未识别的错误统一给通用处置口径
    return `${m}｜原因:未归类的 IR 错误|建议:重试;多次失败请把完整错误信息发给管理员排查`;
  }

  /**
   * 错误是否值得自动重试:
   * - IR 已中止(一键清空/片段取消)→ 永久性错误,重试只会空转(attempt 入口再抛),
   *   直接终态(fixes-20261022-1:避免误导性 [IR重试] 日志与 attempts 计数污染);
   * - HTTP 429(限流)/5xx/网络错误/超时 → 可重试;
   * - 其余 4xx(参数类错误,如参考图超限/内容审核拒绝)重试无意义 → 直接失败。
   * 任务状态 failed/cancelled/轮询超时 → 可重试(重新提交新任务)。
   */
  private isIrRetryable(e: Error): boolean {
    if (e instanceof ModelException) {
      // ★结构化标记优先(2026-11-23 复审):厂商层显式标了 unrecoverable 的错误
      //   一律不可重试。旧实现只认三个固定 code,其余 ModelException 落到下面的
      //   文案匹配、对无法识别的消息**默认返回 true** → 确定性拒绝(如音频口径
      //   校验失败)被反复重试,official 通道每次重试都重发一次**付费**云端任务。
      //   不按文案关键词判可恢复性(文案会变、会被漏判),一律看结构化标记。
      if (e.details?.unrecoverable === true) return false;
      if (
        e.code === OPENH3_DIRECT_OUTPUT_VALIDATION_FAILED ||
        e.code === OPENH3_REFERENCE_IMAGE_UNAVAILABLE ||
        e.code === OPENH3_CONTEXT_BUDGET_EXCEEDED ||
        e.code === IR_AUDIO_PROTOCOL_INVALID
      ) {
        return e.retryable;
      }
    }
    const m = (e?.message || '').trim();
    if (m.startsWith('IR 已中止')) return false;
    // 上游上下文超限(vLLM 400 decoder prompt longer than max_model_len,被 sidecar 包成 502):
    // 同一份提示词重发必然同样超限 → 不可重试,否则白等 3 轮。
    if (
      /max_model_len|maximum context length|longer than the maximum/i.test(m)
    ) {
      return false;
    }
    const http = m.match(/^HTTP\s+(\d{3})/);
    if (http) {
      const code = Number(http[1]);
      if (code === 429) return true;
      if (code >= 400 && code < 500) return false;
      return true; // 5xx
    }
    return true;
  }

  /** 单次 IR 提交 + 轮询(照搬 Python 节点;不含重试)。轮询循环抽成 pollIrTask 供续查复用 */
  private async callContextIrApiOnce(
    inputs: MinimaxH3IrInputs,
    modelId?: string,
    episodeId?: string,
  ): Promise<string> {
    // SaaS 模式感知:有会员上下文时用该会员自备的 MINIMAX_API_KEY(严格自备)
    const key = getMemberEnvValue('MINIMAX_API_KEY').trim();
    const base = (process.env.MINIMAX_API_BASE || 'https://api.minimax.cn').replace(
      /\/+$/,
      '',
    );
    const headers = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${key}`,
    };
    const content: Array<Record<string, unknown>> = [
      { type: 'text', text: inputs.prompt },
    ];
    inputs.imageUrls.forEach((url, i) =>
      content.push({
        type: 'image_url',
        image_url: { url },
        role: inputs.imageRoles[i],
      }),
    );
    const body: Record<string, unknown> = {
      model: 'MiniMax-H3',
      content,
      duration: inputs.duration,
    };
    if (inputs.ratio) body.ratio = inputs.ratio;

    // 新一轮 IR 尝试清除该片段的取消标记(上一次尽力取消只对旧轮询生效,不影响本次)
    if (episodeId) this.abortedEpisodes.delete(episodeId);
    // 完整提交内容(全文):提示词逐字、每张参考图 url+role、duration/ratio——排障时
    // 与 MiniMax 控制台的任务详情可直接比对;Authorization 只打脱敏尾 4 位,防泄漏
    this.dbg(
      `[IR提交] POST ${base}/v2/h3_context_ir 完整请求体:\n${JSON.stringify(body, null, 2)}`,
    );
    const submit = await this.httpJson(`${base}/v2/h3_context_ir`, {
      method: 'POST',
      headers,
      body,
    });
    this.dbg(`[IR提交] 响应原文: ${JSON.stringify(submit)}`);
    const taskId = submit?.task_id;
    if (!taskId) {
      throw new Error(
        `Context-IR 未返回任务 ID: ${JSON.stringify(submit)?.slice(0, 300)}`,
      );
    }
    this.emit(
      'log',
      `[IR提交] task_id=${taskId} base=${base} key=****${key.slice(-4)} ratio=${inputs.ratio || '(adaptive)'} duration=${inputs.duration} 参考图=${inputs.imageUrls.length}张 提示词=${inputs.prompt.length}字`,
    );

    // task_id 续查前提(fixes-20261022-1):轮询前先落表(带完整快照),中止后重启可续查
    if (episodeId && modelId) {
      await this.savePendingTaskId(episodeId, modelId, inputs, taskId);
    }
    return this.pollIrTask(taskId, episodeId, MinimaxH3IrService.clearEpoch);
  }

  /**
   * skill 后端单次改写(MINIMAXH3_IR_BACKEND=skill):不调 MiniMax 云端 IR,
   * 改用本地文本大模型(MINIMAXH3_IR_SKILL_MODEL)按官方开源 h3-prompt-writing
   * skill 把提示词改写为 H3 推荐结构。重试/中止语义与 official 路径共用
   * callContextIrApiLoop(本方法抛错即触发重试)。改写 LLM 不看参考图(输入即文本),
   * 参考清单只用于固定 <Picture N> 编号与角色语义。
   */
  private async callSkillRewriteOnce(
    inputs: MinimaxH3IrInputs,
    modelId?: string,
    episodeId?: string,
  ): Promise<string> {
    const mode = this.deriveSkillMode(inputs);
    const audioUrls = inputs.audioUrls || [];
    const imageRefList = inputs.imageUrls
      .map((_, i) => {
        const role = inputs.imageRoles[i] || 'reference_image';
        const roleDesc =
          role === 'first_frame'
            ? '首帧(0.00秒锚点)'
            : role === 'last_frame'
              ? '尾帧(时长结束锚点)'
              : '参考图';
        return `<Picture ${i + 1}> role=${role}(${roleDesc})`;
      })
      .join('\n');
    // 独立参考音频与图片各自独立编号(<Audio N> 不看 <Picture N> 的序号),
    // 写进任务参数让改写模型固定标签语义:音色/音乐/音效参考只能挂在 <Audio N> 上。
    const audioRefList = audioUrls
      .map((_, i) => `<Audio ${i + 1}> role=reference_audio(独立参考音频)`)
      .join('\n');
    const refList = [imageRefList, audioRefList].filter(Boolean).join('\n');
    const systemPrompt = buildH3SkillSystemPrompt(
      mode,
      inputs.duration,
      inputs.ratio || '',
      refList,
      // 角色音色保留护栏(厂商层补充规则):官方 REF2V 指南只把音色放在「说话人首次出现」
      // 与 `<Audio N>` 两个槽位,而参考音频并非每段都挂 → 实测 292 条真实改写里音色在
      // subject_definitions 只保留 58%,不开口的角色音色彻底消失。护栏追加在末尾(近因效应)。
      undefined,
      [VOICE_TIMBRE_OVERLAY_FILE],
    );
    const userMsg =
      `请把下面这段 MiniMax H3 视频片段提示词改写为符合系统提示词规范与所选模式(${mode})的最终提示词。` +
      // 输入侧也归一:衍生视频延长引导语「向后延续<Video 1>」会在最终提交 prompt 里,
      // 但 skill 不提供视频参考 —— 转成 [视频1] 让模型原样保留,IR 产物再由适配器
      // 提交时转回 <Video 1> 注入 ref_videos,避免模型幻觉输出 <Video N> 触发质量门重试
      `只输出改写结果全文,不要任何解释。\n\n【原始提示词】\n${normalizeSkillVideoTags(inputs.prompt)}`;
    this.dbg(
      `[IR提交](skill) 模式=${mode} model=${resolveIrSkillModel()} duration=${inputs.duration} ratio=${inputs.ratio || '(adaptive)'} ` +
        `参考=${inputs.imageUrls.length}张 参考音频=${audioUrls.length}条 systemPrompt=${systemPrompt.length}字 userMsg=${userMsg.length}字` +
        (refList ? `\n[IR提交](skill) 参考清单:\n${refList}` : ''),
    );
    this.emit(
      'log',
      `[IR提交](skill) episode=${episodeId || '(无)'} mode=${mode} model=${resolveIrSkillModel()} ` +
        `ratio=${inputs.ratio || '(adaptive)'} duration=${inputs.duration} 参考=${inputs.imageUrls.length}张 参考音频=${audioUrls.length}条 提示词=${inputs.prompt.length}字`,
    );
    const response = await this.modelSDK.process({
      modelId: resolveIrSkillModel(),
      taskType: 'text',
      operation: 'chat',
      input: { text: userMsg },
      systemPrompt,
      options: {
        // 适配器默认 180s 超时,实测 deepseek-v4-pro(reasoning)处理 4 万字符
        // 系统提示词需 3 分钟以上(2026-10-26 赌桌梭哈片段 180s 被掐→降级 flash),
        // 放宽到 10 分钟(与剧本生成等长文本调用同档)
        timeout: 600_000,
      },
      parameters: {
        // maxTokens=正文期望长度:适配器对推理模型自动追加 reasoningTokenBuffer
        // (deepseek model.json=24000),远低于变体 maxOutputTokens 上限;
        // 不传时厂商按服务端默认值截断,REF2V 六段长输出有被截断风险
        maxTokens: 8192,
        temperature: 0.4,
      },
    });
    if (!response.success) {
      throw new Error(
        `Skill 改写模型(${resolveIrSkillModel()})调用失败: ${response.error?.message || '未知错误'}`,
      );
    }
    let text = (response.data?.content || '').toString().trim();
    // 部分模型会包 markdown 代码围栏,剥掉再校验
    text = text.replace(/^```[a-zA-Z]*\s*\n/, '').replace(/\n```\s*$/, '').trim();
    // 音频业务口径归一(配乐段强制 N/A);环境音实质性的**报错**仍在下面的
    // inspectH3OutputQuality 里(作为最后一道门,不遮蔽台词错位等更致命错误)
    text = this.applyAudioProtocol(text, episodeId).text;
    // skill 不提供视频参考:模型若把 [视频N] 幻觉改写成 <Video N>,归一回 [视频N],
    // 避开质量门确定性失败重试(2次白跑),编号仍由下游适配器转成 <Video N> 注入 ref_videos
    text = normalizeSkillVideoTags(text);
    const { dialogue } = extractOpenH3Dialogue(inputs.prompt);
    // 源文可溯口播:剧本分解偶尔把台词写成散文(如「说晚上饭局改八点」)且 dialogue 留空,
    // H3 skill 规范要求所有口播写进 <d>,模型照做后多出的 <d> 不能算「新增语音」
    const groundedSpeech = extractGroundedSpeech(inputs.prompt);
    const { invalid, metrics } = inspectH3OutputQuality({
      mode,
      text,
      dialogue,
      pictureCount: inputs.imageUrls.length,
      audioCount: inputs.audioUrls?.length,
      groundedSpeech,
    });
    this.emit(
      'log',
      `[IR台词指标](skill) episode=${episodeId || '(无)'} locked=${metrics.lockedCount} ` +
        `verbatim=${metrics.verbatimCount} missing=${metrics.missingCount} duplicate=${metrics.duplicateCount} ` +
        `unlocked=${metrics.unlockedCount} grounded=${metrics.groundedCount} voiceoverBad=${metrics.voiceoverInvalidCount} ` +
        `musicConflict=${metrics.musicContradictionCount} accepted=${invalid === null}`,
    );
    if (invalid) {
      throw new Error(`Skill 改写输出校验失败(mode=${mode}): ${invalid}`);
    }
    this.emit(
      'log',
      `[IR完成](skill) episode=${episodeId || '(无)'} mode=${mode} 实际模型=${response.metadata.modelId} 输出长度=${text.length}`,
    );
    this.dbg(`[IR完成](skill) 改写结果全文:\n${text}`);
    return text;
  }

  /**
   * openh3 后端单次编译(MINIMAXH3_IR_BACKEND=openh3,2026-10-28):调自有 GPU 机上的
   * OpenH3-IR sidecar(VL 真读参考图 + 100+ 条命名规则校验,协议见 openh3/openh3-client.ts)。
   * 重试/中止语义与 official/skill 路径共用 callContextIrApiLoop(本方法抛错即触发重试)。
   * 参考图内容寻址上传(sha256,进程内去重,同图跨片段不重传):
   * - r2v 参考图单张失败 → 跳过并重编号 <Picture N>(与适配器取料失败同语义);
   * - fl2v 首尾帧任一失败 → 直接抛错(首尾帧锚点语义不可降级);
   * - r2v 全部失败 → 抛错(不降级为纯文本编译,防语义漂移)。
   * 产物与 official/skill 同为官方 Context-IR 格式,必备字段校验复用
   * validateH3SkillOutput(mode 按原输入推导,与 h3ir 按附件自动推导一致)。
   */
  private async callOpenH3Once(
    inputs: MinimaxH3IrInputs,
    modelId?: string,
    episodeId?: string,
    attempt: number = 1,
    maxAttempts: number = IR_MAX_RETRY_TIMES,
  ): Promise<string> {
    void modelId; // 签位与 callSkillRewriteOnce 对齐(sidecar 编译不区分变体)
    if (!resolveIrOpenH3Url()) {
      throw new Error('openh3 后端未配置 MINIMAXH3_IR_OPENH3_URL');
    }
    if (resolveIrOpenH3Mode() === 'direct') {
      return this.callOpenH3DirectOnce(inputs, episodeId, attempt, maxAttempts);
    }
    // 新一轮尝试清除该片段取消标记(与 official/skill 同语义)
    if (episodeId) this.abortedEpisodes.delete(episodeId);
    const startedAt = Date.now();
    const isFl2v = inputs.imageRoles.includes('first_frame');

    // 1) 参考图逐张「下载 + 上传」(串行:图量≤9、单张秒级;失败语义按模式区分;
    //    role 映射为 h3ir 词汇表:first_frame→frame_anchor_first / last_frame→
    //    frame_anchor_last / reference_image→subject,contract v2 实测口径)。
    //    note 携带提示词中该图的绑定语句(角色「面部图+服装图=同一人」/场景图「仅风格
    //    参考」等)——不传时 analyzer 会把每张图当独立主体(6 图变 6 人的角色分裂根因)
    const assetNotes = extractOpenH3AssetNotes(
      inputs.prompt,
      inputs.imageUrls.length,
    );
    const okAttachments: Array<{ sha256: string; role: string; note?: string }> = [];
    const failedIdx: number[] = [];
    let transferredCount = 0; // 实际网络传输张数(去重跳过的不计)
    for (let i = 0; i < inputs.imageUrls.length; i++) {
      const role = inputs.imageRoles[i] || 'reference_image';
      try {
        const asset = await fetchImageAsset(inputs.imageUrls[i], HTTP_TIMEOUT_MS);
        const transferred = await putOpenH3Asset(
          resolveIrOpenH3Url(),
          asset,
          HTTP_TIMEOUT_MS,
        );
        if (transferred) transferredCount++;
        okAttachments.push({
          sha256: asset.sha256,
          role: resolveOpenH3AssetRole(role, assetNotes[i]),
          note: assetNotes[i],
        });
      } catch (e) {
        const msg = (e as Error)?.message || String(e);
        if (isFl2v) {
          throw new Error(`openh3 首尾帧上传失败(role=${role}): ${msg}`);
        }
        failedIdx.push(i);
        this.emit(
          'warn',
          `[IR提交](openh3) 参考图[${i + 1}] 上传失败跳过(标签将重编号): ${msg}`,
        );
      }
    }
    if (inputs.imageUrls.length > 0 && okAttachments.length === 0) {
      throw new Error(
        `openh3 参考图全部上传失败(共${inputs.imageUrls.length}张),不降级为纯文本编译`,
      );
    }
    // 2) <d> 台词提取为 h3ir 顶层 dialogue(锁定入口,实测 2026-10-28 三轮归因:
    //    嵌 intent 不被识别,改写后被 D4 拒或被 Q2 丢弃;先提取再重编号,互不影响)。
    //    槽位标记(2026-10-29 round-11 实测:剥离后在原位留 [DIALOGUE-N] 锚点,
    //    32B 首过 ready+0 修正轮+台词全部落位——不放锚点时 0/4 全 degraded;
    //    env MINIMAXH3_IR_OPENH3_SLOTS=0 可关)
    const slotMarkers = (process.env.MINIMAXH3_IR_OPENH3_SLOTS || '1').trim() !== '0';
    const { intent: dialogueStripped, dialogue, skipped: skippedLang } =
      extractOpenH3Dialogue(inputs.prompt, { slotMarkers });
    if (skippedLang > 0) {
      this.emit(
        'warn',
        `[IR提交](openh3) ${skippedLang} 段 <d> 台词语言不在 h3ir 词汇表,保留在 intent 由写作模型处理`,
      );
    }
    // 3) 失败标签重编号(<Picture N> 按存活序重排,失败标记删除)
    const intent =
      failedIdx.length > 0
        ? renumberPictureTags(
            dialogueStripped,
            failedIdx,
            inputs.imageUrls.length,
          )
        : dialogueStripped;
    // 3.5) 台词 speaker 富化(round-09 实测:裸中文名会被 32B 张冠李戴;
    //     补参考图锚点钉到正确主体。须在重编号后做,编号口径才与附件序一致)
    const enrichedDialogue = enrichOpenH3DialogueSpeakers(
      dialogue,
      extractOpenH3CharacterPictures(intent, okAttachments.length),
    );

    // 3.6) 结构契约钉入 intent(2026-10-31 e80ce5f7 三连败根因:32B 写作模型在复杂
    //     输入下产出非结构化散文,subject_definitions/summary 等六段全缺,S1-missing-
    //     section 拒光,修正轮也补不回)。h3ir 系统提示词不强制结构时,由我方在 intent
    //     尾部显式声明必备段与形态,把「写结构」从模型自觉变成硬约束。
    //     只加结构要求,不改剧情语义;图片覆盖一并声明(附件每张都是必要主体/参照,
    //     防 analyzer 主动剪枝——2026-10-30/31 两次 ready/degraded 均丢 4 图实录)。
    const intentWithContract =
      intent +
      '\n\n【输出结构契约(必须严格遵守,缺一即废稿)】\n' +
      '产物必须依次包含以下六个段落标题(英文原名、行首、冒号结尾,每段有实质内容):\n' +
      'subject_definitions: 逐个为出场人物建立 <Subject N> 并绑定其参考图 <Picture N>(脸照与装束照属同一人的合并为一个 Subject);\n' +
      'summary: 一段剧情与风格概述;\n' +
      'retention_analysis: 每个 Subject/场景参考图在各镜头的保留方式;\n' +
      'detailed_description: 按 [Shot 1]/[Shot 2]… 逐镜头详写;台词逐字放在 <d>[Chinese] …</d> 内,填入对应 [DIALOGUE-N] 锚点位置,不得增删改;\n' +
      'overall_soundscape: 环境音与动作音效;\n' +
      'non_diegetic_music: 无配乐写 N/A。\n' +
      `本次共 ${okAttachments.length} 张参考图,每张都是必要的主体或场景参照——` +
      '出场人物的参考图必须在 subject_definitions 中被引用,不得遗漏、不得只给部分人物建 Subject。';

    this.emit(
      'log',
      `[IR提交](openh3) episode=${episodeId || '(无)'} url=${resolveIrOpenH3Url()} ` +
        `参考图=${okAttachments.length}/${inputs.imageUrls.length}张(新上传${transferredCount}张) ` +
        `dialogue=${dialogue.length}句 duration=${inputs.duration}s 提示词=${intent.length}字` +
        ` shots=${extractOpenH3ShotCount(inputs.prompt) ?? '自动'}`,
    );
    this.dbg(
      `[IR提交](openh3) 完整请求 intent:\n${intent}\n附件: ${okAttachments
        .map(
          (a, i) =>
            `#${i + 1} ${a.sha256.slice(0, 12)}… role=${a.role}` +
            (a.note ? ` note=${a.note.slice(0, 60)}` : ' note=(无)'),
        )
        .join(' | ') || '(无)'}\ndialogue: ${JSON.stringify(enrichedDialogue)}`,
    );

    // 4) 提交编译(同步等待:5090 实测约 15~20s,超时 10 分钟档防 VL 排队)。
    //    shots 预声明镜头数(取自提示词【分镜N】标记;round-02 实测可消除 P5 相机词汇失败)
    const shotCount = extractOpenH3ShotCount(inputs.prompt);
    const resp = await postOpenH3Brief(
      resolveIrOpenH3Url(),
      {
        intent: intentWithContract,
        seconds: inputs.duration,
        aspect: inputs.ratio || undefined,
        assets: okAttachments.map((a) => ({
          sha256: a.sha256,
          kind: 'image' as const,
          role: a.role,
          ...(a.note ? { note: a.note } : {}),
        })),
        dialogue: enrichedDialogue.length
          ? enrichedDialogue.map((d) => {
              const line: any = { text: d.text, language: d.language };
              if (d.speaker) line.speaker = d.speaker;
              if (d.voiceover) line.voiceover = true;
              return line;
            })
          : undefined,
        effort: resolveIrOpenH3Effort(),
        ...(shotCount ? { shots: shotCount } : {}),
      },
      600_000,
    );
    // 4.5) 质量门:信封 status/source/fallback_reason/rejected_rules 全量入日志
    // (2026-10-28 观测黑洞根治——此前只取 ir.prompt,degraded 发生却日志无迹)。
    // degraded=写作模型产物被校验规则拒光、h3ir 回退确定性草稿(不消费剧情,
    // 与 draft.py 模板逐字一致,实测「白背景+四镜头轮转+台词全堆 S1」)——
    // 用户决策(2026-10-28):草稿兜底等于出烂片,抛错中止进既有重试,不出片。
    const meta = extractOpenH3BriefMeta(resp);
    this.emit(
      'log',
      `[IR响应](openh3) episode=${episodeId || '(无)'} status=${meta.status || '?'} source=${meta.source || '?'} ` +
        `analyzer=${meta.analyzerModel || '?'} prose=${meta.proseModel || '(无)'} fix轮次=${meta.fixRounds ?? '?'} ` +
        `编译用时=${Date.now() - startedAt}ms${meta.fallbackReason ? ` fallback=${meta.fallbackReason}` : ''}`,
    );
    if (meta.status === 'degraded' || (meta.source === 'draft' && meta.fallbackReason)) {
      // 先试机械自愈(2026-10-28 round-07/08:32B 内容已达生产级,失败全是
      // markdown 装饰/台词包装/幻觉前缀等形态问题,h3ir 修正轮越改越坏)——
      // 自愈只做不改语义的形态归一,成功后照常走 validateH3SkillOutput 双保险;
      // 失败(含锁定台词缺失这类内容问题)才抛错中止。
      const rescued = rescueOpenH3RejectedWritten(meta.rejectedWritten || '', dialogue);
      if (rescued) {
        this.emit(
          'warn',
          `[IR自愈](openh3) episode=${episodeId || '(无)'} degraded 但被拒稿自愈成功,` +
            `采用自愈文本: ${rescued.fixes.join(' / ')}`,
        );
        const mode0 = this.deriveSkillMode(inputs);
        const invalid0 = validateH3SkillOutput(mode0, rescued.text);
        if (invalid0) {
          throw new Error(
            `openh3 brief 自愈文本未过字段校验(mode=${mode0}): ${invalid0}`,
          );
        }
        // 音频业务口径(2026-11-22 复审 HIGH-4:自愈文本此前绕过全部音频门)
        const audio0 = this.applyAudioProtocol(rescued.text, episodeId);
        if (audio0.invalid) {
          throw new Error(`openh3 brief 自愈文本未过音频口径校验: ${audio0.invalid}`);
        }
        rescued.text = audio0.text;
        // 图片覆盖门同样适用自愈文本(2026-10-31 e80ce5f7 实录):degraded 被自愈救回
        // 的稿子也可能只有部分附件被引用(苏福 2 图 + 场景,林宸/苏清鸢 4 图零引用),
        // 此前门只挂 ready 路径,自愈稿带着缺口落库——与 ready 同阈值拦截,进重试。
        const unref0 = findUnreferencedPictures(rescued.text, okAttachments.length);
        if (unref0.length >= 2) {
          throw new Error(
            `openh3 自愈文本图片覆盖不全: 附件 ${okAttachments.length} 张,零引用 ${unref0.length} 张` +
            `(未引用=${unref0.map((n) => `<Picture ${n}>`).join('、')})——按劣稿拒绝,进重试`,
          );
        }
        if (unref0.length === 1) {
          this.emit(
            'warn',
            `[IR覆盖](openh3) episode=${episodeId || '(无)'} 自愈文本有 1 张附件零引用(<Picture ${unref0[0]}>),未达拒收阈值,放行`,
          );
        }
        this.emit(
          'log',
          `[IR完成](openh3) episode=${episodeId || '(无)'} mode=${mode0} 编译用时=${Date.now() - startedAt}ms 输出长度=${rescued.text.length}(自愈)`,
        );
        this.dbg(`[IR完成](openh3) 自愈后 brief 全文:\n${rescued.text}`);
        return rescued.text;
      }
      throw new Error(
        `openh3 brief degraded(写作产物被拒,回退确定性草稿;被拒稿自愈也不可用): ${meta.fallbackReason || '(无原因)'}` +
          (meta.rejectedRules.length
            ? ` | rejected_rules: ${meta.rejectedRules.slice(0, 6).join(' ; ')}`
            : '') +
          ` | analyzer=${meta.analyzerModel || '?'}`,
      );
    }
    if (meta.status === 'needs_input') {
      this.emit(
        'warn',
        `[IR响应](openh3) h3ir 请求澄清(needs_input),按 default_if_unanswered 继续;建议检查提示词语义`,
      );
    }
    let text = extractOpenH3IrText(resp);

    // 5) 产物必备字段校验(h3ir 校验门在前,这里是双保险,与 skill 同构)
    const mode = this.deriveSkillMode(inputs);
    const invalid = validateH3SkillOutput(mode, text);
    if (invalid) {
      throw new Error(`openh3 brief 校验失败(mode=${mode}): ${invalid}`);
    }
    // 5.5) 音频业务口径(2026-11-22 复审 HIGH-4:brief 路径此前只过字段存在性,
    //      环境音实质性与配乐归一都没跑)
    const audio = this.applyAudioProtocol(text, episodeId);
    if (audio.invalid) {
      throw new ModelException(
              `openh3 brief 音频口径校验失败: ${audio.invalid}`,
              IR_AUDIO_PROTOCOL_INVALID,
              400,
              false,
              { unrecoverable: true },
            );
    }
    text = audio.text;
    // 6) 图片覆盖门(2026-10-30 e80ce5f7 生产实录):status=ready 但产物只给部分附件
    // 建 Subject/引用,其余零引用(7 张丢 4 张)——装配与配对 note 均正确,丢图发生在
    // h3ir 服务端 analyzer/写作主动剪枝。ready ≠ 全覆盖:缺口 ≥2 判劣稿,抛错进
    // 既有重试循环(每次重新采样,analyzer 不稳定,重跑可恢复;单张缺口容忍防误杀)。
    const unref = findUnreferencedPictures(text, okAttachments.length);
    if (unref.length >= 2) {
      throw new Error(
        `openh3 brief 图片覆盖不全: 附件 ${okAttachments.length} 张,产物零引用 ${unref.length} 张` +
        `(未引用=${unref.map((n) => `<Picture ${n}>`).join('、')})——按劣稿拒绝,进重试`,
      );
    }
    if (unref.length === 1) {
      this.emit(
        'warn',
        `[IR覆盖](openh3) episode=${episodeId || '(无)'} 产物有 1 张附件零引用(<Picture ${unref[0]}>),未达拒收阈值,放行——留意出片效果`,
      );
    }
    this.emit(
      'log',
      `[IR完成](openh3) episode=${episodeId || '(无)'} mode=${mode} 编译用时=${Date.now() - startedAt}ms 输出长度=${text.length}`,
    );
    this.dbg(`[IR完成](openh3) brief 全文:\n${text}`);
    return text;
  }

  /**
   * openh3 direct 模式单次写作(MINIMAXH3_IR_OPENH3_MODE=direct,2026-10-29):
   * h3-skill 提示词(skill 后端同一套)+ 参考图 URL 直接进多模态消息,经自研
   * sidecar(openh3/sidecar/ir-sidecar.py)转发 32B vLLM——提示词完全自控,
   * 无 h3ir 修正轮(round-07~14 实测修正轮丢台词/抄规则例句,击穿率 3/4)。
   * 与 briefs 路径的差异:参考图免上传(服务器内网拉 OSS)、台词不剥离
   * (与 skill 一致原文进消息,剥离仅用于输出逐字校验)。
   * 校验失败抛错进既有重试循环(每次重新采样,无修正轮污染)。
   */
  private async callOpenH3DirectOnce(
    inputs: MinimaxH3IrInputs,
    episodeId?: string,
    attempt: number = 1,
    maxAttempts: number = IR_MAX_RETRY_TIMES,
  ): Promise<string> {
    if (episodeId) this.abortedEpisodes.delete(episodeId);
    const startedAt = Date.now();
    const mode = this.deriveSkillMode(inputs);
    const notes = extractOpenH3AssetNotes(inputs.prompt, inputs.imageUrls.length);
    // 2026-11-20 第一版:参考图改由平台侧下载并以 data URL 内联(不再让 vLLM 远程抓图)。
    // 2026-11-20 stable 实测翻车复盘:**平台侧下载正文这条路在当前网络下不可行**
    //   —— 参考图是 2048² PNG(4~6MB),本机到自有存储的公网隧道只有 ~310KB/s,
    //      单张 5.8MB 要 18.4s;并发下载把带宽摊薄 → 大图必然 30s 超时
    //      → 被当坏图剔除 → IR 请求只剩 2 张 → 产物把三个角色全绑到 <Picture 1>
    //      (IR 详情弹窗也跟着只剩 1 张图)。
    // 因此改成两级策略:
    //   ① 默认只做 **HEAD 预检**(单张 0.2~0.6s,8 张并发 0.34s):只把「确认已死」
    //      的地址(404/410/403/拒连/解析失败)剔除并重编号;超时/5xx 一律**保留**
    //      (宁可慢,也不能丢图——丢图会让多个角色共用同一张参考图)。
    //   ② 内联(下载+压缩+base64)改为**可选**(env MINIMAXH3_IR_INLINE_MAX_BYTES>0),
    //      默认关闭;开启时若下载瞬时失败,该图**退回原始 URL**,依然不丢图。
    // 预检结果同时给出 content-length,便于日志观测与体积统计。
    const probes = await probeOpenH3Images(inputs.imageUrls, {
      timeoutMs: IR_PROBE_TIMEOUT_MS,
    });
    const deadIdx: number[] = [];
    probes.forEach((p, i) => {
      if (p.alive) return;
      deadIdx.push(i);
      this.emit(
        'warn',
        `[IR参考图](openh3-direct) episode=${episodeId || '(无)'} 第${p.index}张确认已失效,` +
          `本片段剔除并重编号: ${p.reason || ''} | ${p.url.slice(0, 120)}`,
      );
    });
    // 可选内联:只对存活图尝试下载正文;瞬时失败 → 保留原 URL;永久失效 → 二次确认剔除
    const inlineByIndex = new Map<number, OpenH3InlineImagePayload>();
    if (!inlineUnsupported && IR_INLINE_MAX_BYTES > 0) {
      const aliveIdx = probes
        .map((p, i) => (p.alive ? i : -1))
        .filter((i) => i >= 0);
      const outcomes = await fetchAndInlineOpenH3Images(
        aliveIdx.map((i) => inputs.imageUrls[i]),
        {
          timeoutMs: IR_IMAGE_FETCH_TIMEOUT_MS,
          // note 按原始下标对齐到「存活子集」,否则错误消息里的绑定说明会串图
          notes: aliveIdx.map((i) => notes[i]),
        },
      );
      outcomes.forEach((o, k) => {
        const i = aliveIdx[k];
        if (o.error) {
          if (o.error.permanent) {
            deadIdx.push(i);
            this.emit(
              'warn',
              `[IR参考图](openh3-direct) episode=${episodeId || '(无)'} ${o.error.message}`,
            );
          } else {
            this.emit(
              'warn',
              `[IR参考图](openh3-direct) episode=${episodeId || '(无)'} 第${o.index}张平台侧下载失败(` +
                `${o.error.reason}),该图**保留原始 URL** 交由 IR 服务器抓取(不丢图)`,
            );
          }
          return;
        }
        inlineByIndex.set(i, o.payload!);
      });
    }
    // 存活图(按原顺序);死链已剔除
    const keptIdx = probes
      .map((_, i) => i)
      .filter((i) => !deadIdx.includes(i));
    const keptRoles: string[] = [];
    const keptUrls: string[] = [];
    keptIdx.forEach((i) => {
      keptRoles.push(inputs.imageRoles[i] || 'reference_image');
      keptUrls.push(inputs.imageUrls[i]);
    });
    if (inputs.imageUrls.length > 0 && keptIdx.length === 0) {
      throw new ModelException(
        `openh3 参考图全部确认失效(共${inputs.imageUrls.length}张),不降级为纯文本写作:` +
          `${probes.find((p) => !p.alive)?.reason || ''}`,
        OPENH3_REFERENCE_IMAGE_UNAVAILABLE,
        400,
        false,
        { unrecoverable: true, total: inputs.imageUrls.length },
      );
    }
    // 坏图标签重编号(与 briefs 路径 / 视频适配器同语义:坏图标记删除,其余按存活序重排)
    const effectivePrompt =
      deadIdx.length > 0
        ? renumberPictureTags(
            inputs.prompt,
            deadIdx,
            inputs.imageUrls.length,
          )
        : inputs.prompt;
    // 绑定说明按「重编号后的提示词」重算:编号口径必须与实际送出的图片顺序一致
    const keptNotes = extractOpenH3AssetNotes(effectivePrompt, keptIdx.length);
    // 最终送出的图:**按图混合**——内联成功用 data URL,下载失败的用原始 URL。
    // 不做「全有或全无」:一张图下载失败不该把其余 6 张也拖回远程抓图
    // (vLLM 抓远程图正是那个 500 空 message 的来源)。
    // 内联总预算只作闸门:超预算的那几张退回原始 URL(请求体不能无限膨胀)。
    let inlineBudgetLeft = IR_INLINE_MAX_BYTES;
    const inlinedPayloads: OpenH3InlineImagePayload[] = [];
    const finalImageUrls = keptIdx.map((i) => {
      const p = inlineByIndex.get(i);
      if (!p) return inputs.imageUrls[i];
      if (p.base64Length > inlineBudgetLeft) return inputs.imageUrls[i];
      inlineBudgetLeft -= p.base64Length;
      inlinedPayloads.push(p);
      return p.dataUrl;
    });
    const useInline = inlinedPayloads.length > 0;
    const buildUser = (imageUrls: string[]) =>
      buildOpenH3DirectMessages({
        mode,
        duration: inputs.duration,
        ratio: inputs.ratio || '',
        prompt: effectivePrompt,
        imageUrls,
        imageRoles: keptRoles,
        notes: keptNotes,
      });
    const { system, user } = buildUser(finalImageUrls);
    // 台词剥离仅用于输出校验(原文保留 {…} 标记进消息,与 skill 路径一致)
    const { dialogue } = extractOpenH3Dialogue(effectivePrompt);
    // 参考图主机分布(2026-11-20):本平台存储(自建域名/OSS bucket)的地址是稳定地址;
    // 托管网关(ComfyUI /view、豆包 TOS 签名等)是短命地址,实例回收/签名过期即失效。
    // 平台侧已逐张下载验证可达,但短命地址随时可能失效 → 这里把主机分布打进常规日志,
    // 让"哪些参考图还是外链"一眼可见(外链图建议重新生成,转存后才是稳定地址)。
    const hostSummary = new Map<string, number>();
    for (const u of keptUrls) {
      let host = '(相对路径)';
      try {
        host = new URL(u).host;
      } catch {
        /* 非法 URL 保持占位 */
      }
      hostSummary.set(host, (hostSummary.get(host) || 0) + 1);
    }
    const hosts = Array.from(hostSummary.entries())
      .map(([h, n]) => `${h}×${n}`)
      .join(',');
    this.emit(
      'log',
      `[IR提交](openh3-direct) episode=${episodeId || '(无)'} url=${resolveIrOpenH3Url()} mode=${mode} ` +
        `参考图=${keptIdx.length}/${inputs.imageUrls.length}张` +
        `${deadIdx.length ? `(剔除${deadIdx.length}张确认失效)` : ''} ` +
        `内联${inlinedPayloads.length}张/送URL${keptIdx.length - inlinedPayloads.length}张 ` +
        `${hosts ? `主机=${hosts} ` : ''}` +
        `dialogue校验=${dialogue.length}句 ` +
        `duration=${inputs.duration}s 提示词=${effectivePrompt.length}字 system=${system.length}字`,
    );
    this.dbg(
      `[IR提交](openh3-direct) 参考清单: ${inputs.imageUrls
        .map((u, i) => `#${i + 1} ${u.slice(0, 80)}${notes[i] ? ` note=${notes[i]!.slice(0, 60)}` : ''}`)
        .join(' | ') || '(无)'}`,
    );
    // 角色→参考图绑定(2026-11-04 错位根治):打印源提示词里的权威分工,
    // 事后可与产物 subject_definitions 逐条比对,定位是哪一张图被模型丢掉/错配
    const roleBindings = extractOpenH3CharacterPictureRoles(
      effectivePrompt,
      keptIdx.length,
    );
    this.dbg(
      `[IR绑定](openh3-direct) episode=${episodeId || '(无)'} ${roleBindings
        .map(
          (r) =>
            `${r.name}:face<${r.faces.join(',') || '-'}>,outfit<${r.outfits.join(',') || '-'}>`,
        )
        .join(' | ') || '(源提示词未解析出角色绑定)'}`,
    );
    // 上下文预算(2026-11-20):system+原文文本 token 与参考图视觉 token 一起占 vLLM 上下文;
    // 超上限时上游报 400(decoder prompt longer than max_model_len),必然失败且重试无意义 →
    // 这里提前压缩输出预算,或直接失败并给出可执行提示。
    const budget = estimateOpenH3RequestBudget({
      system,
      userParts: user,
      images: inlinedPayloads,
    });
    let outputTokens = IR_OUTPUT_TOKEN_BUDGET;
    // 视觉 token 只有在内联(拿到真实像素尺寸)时才算得准;送原始 URL 时尺寸未知 →
    // 日志里显式标「未计」,避免把"文本够用"误读成"整个 prompt 够用"。
    const visionDesc = useInline
      ? `视觉 ${budget.visionTokens}`
      : `视觉未计(${keptIdx.length}张图按原尺寸由 IR 服务器自行读取)`;
    this.emit(
      'log',
      `[IR预算](openh3-direct) episode=${episodeId || '(无)'} 估算文本prompt≈${budget.systemTokens + budget.userTokens} tokens` +
        `(system ${budget.systemTokens}+原文 ${budget.userTokens}+${visionDesc}) ` +
        `输出预算=${outputTokens} 上下文上限=${IR_MAX_MODEL_LEN}`,
    );
    if (budget.totalTokens + outputTokens > IR_MAX_MODEL_LEN) {
      // 连最小输出都放不下(且留 15% 估算误差余量)→ 必然 400,提前失败省掉上游往返与重试
      if (
        budget.totalTokens + IR_MIN_OUTPUT_TOKEN_BUDGET >
        IR_MAX_MODEL_LEN * 1.15
      ) {
        throw new ModelException(
          `openh3 IR 上下文预算不足: 估算prompt≈${budget.totalTokens} tokens` +
            `(system ${budget.systemTokens}+原文 ${budget.userTokens}+${visionDesc})` +
            ` + 最小输出 ${IR_MIN_OUTPUT_TOKEN_BUDGET} > 上限 ${IR_MAX_MODEL_LEN}` +
            `(参考图视觉 token 占大头;请减少参考图数量,或让管理员上调 vLLM --max-model-len)`,
          OPENH3_CONTEXT_BUDGET_EXCEEDED,
          400,
          false,
          { unrecoverable: true, ...budget, limit: IR_MAX_MODEL_LEN },
        );
      }
      outputTokens = Math.max(
        IR_MIN_OUTPUT_TOKEN_BUDGET,
        IR_MAX_MODEL_LEN - budget.totalTokens,
      );
      this.emit(
        'warn',
        `[IR预算](openh3-direct) episode=${episodeId || '(无)'} 输出预算压缩 ` +
          `${IR_OUTPUT_TOKEN_BUDGET}→${outputTokens}(提示词+输出超出上限 ${IR_MAX_MODEL_LEN})`,
      );
    }
    const writeReq = (userParts: unknown[]) =>
      postOpenH3DirectWrite(
        resolveIrOpenH3Url(),
        {
          messages: toOpenAIMessages(system, userParts),
          maxTokens: outputTokens,
          temperature: 0.3,
          dialogue,
        },
        600_000,
        resolveIrOpenH3Token(),
      );
    let resp: Awaited<ReturnType<typeof postOpenH3DirectWrite>>;
    try {
      resp = await writeReq(user);
    } catch (e) {
      // 内联(data URL)模式被上游以 4xx 拒绝 → 退回原始 URL 再试一次:
      // 兼容不接受 data URL 的 vLLM 版本,避免内联把整条 IR 打死。
      // 只在「上游明确 4xx」时降级(网络异常/5xx 换载荷也没用,不做无谓的二次写入),
      // 并记进程级标记:后续 direct 写作一律用原始 URL,不在每条片段上重复试错。
      const msg = (e as Error)?.message || '';
      if (!useInline || !isOpenH3UpstreamPayloadRejected(msg)) throw e;
      inlineUnsupported = true;
      this.emit(
        'warn',
        `[IR参考图](openh3-direct) episode=${episodeId || '(无)'} 内联(data URL)被上游拒绝,` +
          `退回原始 URL 重试一次,后续 direct 写作一律用 URL: ${msg.slice(0, 200)}`,
      );
      resp = await writeReq(buildUser(keptUrls).user);
    }
    // 部分模型会包 markdown 代码围栏,剥掉再校验(与 skill 路径同款处理)
    let text = resp.text
      .replace(/^```[a-zA-Z]*\s*\n/, '')
      .replace(/\n```\s*$/, '')
      .trim();
    // 音频业务口径归一(配乐段强制 N/A);环境音实质性报错在下面的质量门里(最后一道门)
    text = this.applyAudioProtocol(text, episodeId).text;
    const { invalid, metrics, skipReasons } = inspectOpenH3DirectOutput(
      mode,
      text,
      dialogue,
      keptIdx.length,
      effectivePrompt,
      extractGroundedSpeech(effectivePrompt),
    );
    this.emit(
      'log',
      `[IR台词指标](openh3-direct) episode=${episodeId || '(无)'} attempt=${attempt}/${maxAttempts} ` +
        `locked=${metrics.lockedCount} verbatim=${metrics.verbatimCount} missing=${metrics.missingCount} ` +
        `duplicate=${metrics.duplicateCount} unlocked=${metrics.unlockedCount} grounded=${metrics.groundedCount} markerLeak=${metrics.markerLeakCount} ` +
        `bareLang=${metrics.bareLanguageTagCount} malformed=${metrics.malformedDialogueTagCount} ` +
        `voiceover=${metrics.voiceoverCount} voiceoverBad=${metrics.voiceoverInvalidCount} ` +
        `musicConflict=${metrics.musicContradictionCount} subjectBad=${metrics.subjectInvalidCount} ` +
        `speakerBad=${metrics.speakerInvalidCount} semanticBad=${metrics.semanticInvalidCount} ` +
        `semanticSkip=${metrics.semanticSkipCount} ` +
        `pictureBad=${metrics.pictureBindingInvalidCount} cardBad=${metrics.cardFactInvalidCount} ` +
        `aliasSubjects=${metrics.aliasSubjectCount} tagMissing=${metrics.subjectTagMissingCount} ` +
        `aliasSkip=${metrics.aliasSkipCount} ` +
        (skipReasons.length ? `skip=${skipReasons.join(' / ')} ` : '') +
        `finishReason=${resp.finishReason || '(none)'} accepted=${invalid === null}`,
    );
    if (invalid) {
      // 校验失败也留全文底(2026-10-31 台词逐字校验失败:看不到模型实际把台词
      // 写成什么样就无法定位是改写/漏句/格式问题)——含台词段原文便于对照
      this.dbg(`[IR失败](openh3-direct) 校验失败=${invalid}\n实际产出全文:\n${text}`);
      throw new ModelException(
        `openh3 direct 输出校验失败(mode=${mode}): ${invalid}`,
        OPENH3_DIRECT_OUTPUT_VALIDATION_FAILED,
        500,
        true,
        {
          mode,
          invalid,
          metrics,
          finishReason: resp.finishReason,
          attempt,
          maxAttempts,
          unrecoverable: false,
        },
      );
    }
    this.emit(
      'log',
      `[IR完成](openh3-direct) episode=${episodeId || '(无)'} mode=${mode} model=${resp.model || '?'} ` +
        `用时=${Date.now() - startedAt}ms(vLLM ${resp.wallS ?? '?'}s) 输出长度=${text.length}`,
    );
    this.dbg(`[IR完成](openh3-direct) 改写结果全文:\n${text}`);
    return text;
  }

  /** 由 IR 输入的参考媒体角色推导 skill 改写模式(与 assemble 的角色语义一致) */
  private deriveSkillMode(inputs: MinimaxH3IrInputs): H3SkillMode {
    if (inputs.imageRoles.includes('first_frame')) return 'FL2V';
    // 只有音频没有图片也是全参考模式(T2V 三段结构没有 <Audio N> 的定义段)。
    if (inputs.imageUrls.length > 0 || (inputs.audioUrls || []).length > 0) return 'REF2V';
    return 'T2V';
  }

  /**
   * 轮询一个 MiniMax 任务直到终态(POST 路径与 task_id 续查路径共用)。
   * 中止检测:clearEpoch 变化(一键清空)/abortedEpisodes(单片段取消)即抛错。
   * 中止时不清 pending_task_id(云端任务仍在跑,重启后续查复用)。
   */
  private async pollIrTask(
    taskId: string,
    episodeId: string | undefined,
    epochAtStart: number,
  ): Promise<string> {
    // SaaS 模式感知:有会员上下文时用该会员自备的 MINIMAX_API_KEY(严格自备)
    const key = getMemberEnvValue('MINIMAX_API_KEY').trim();
    const base = (process.env.MINIMAX_API_BASE || 'https://api.minimax.cn').replace(
      /\/+$/,
      '',
    );
    const headers = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${key}`,
    };
    const pollStartedAt = Date.now();
    for (let i = 0; i < POLL_MAX_ATTEMPTS; i++) {
      // 一键清空中止:队列被清空后本 IR 结果已无消费者,继续轮询纯浪费(每段 20~95s)
      if (MinimaxH3IrService.clearEpoch !== epochAtStart) {
        throw new Error('IR 已中止(视频队列被一键清空)');
      }
      // 单片段取消联动(运行中任务尽力取消):下一拍即中止,不再等 20~95s
      if (episodeId && this.abortedEpisodes.has(episodeId)) {
        throw new Error('IR 已中止(片段任务被取消)');
      }
      await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS));
      const data = await this.httpJson(
        `${base}/v2/query/video_generation/${taskId}`,
        { method: 'GET', headers },
      );
      const task = data?.task || {};
      // 每次轮询都打:序号/已等待/响应原文(succeeded 时原文含完整优化结果)
      this.dbg(
        `[IR轮询] 第${i + 1}/${POLL_MAX_ATTEMPTS}次 已等待=${Date.now() - pollStartedAt}ms GET /v2/query/video_generation/${taskId} 响应原文: ${JSON.stringify(data)}`,
      );
      if (task.status === 'succeeded') {
        const optimized = (task.content?.prompt || '').toString().trim();
        if (optimized) {
          // 音频业务口径(2026-11-22 复审 HIGH-4:official 路径此前**零校验**,
          // 产物直接落库 —— 环境音缺失/占位与违规配乐都没人拦)
          const audio = this.applyAudioProtocol(optimized, episodeId);
          if (audio.invalid) {
            throw new ModelException(
              `Context-IR 音频口径校验失败: ${audio.invalid}`,
              IR_AUDIO_PROTOCOL_INVALID,
              400,
              false,
              { unrecoverable: true },
            );
          }
          this.dbg(`[IR轮询] 优化后提示词(全文 ${audio.text.length}字):\n${audio.text}`);
          return audio.text;
        }
        throw new Error('Context-IR 返回空 prompt');
      }
      if (task.status === 'failed' || task.status === 'cancelled') {
        throw new Error(`Context-IR 任务${task.status}`);
      }
    }
    throw new Error(
      `Context-IR 轮询超时(>${(POLL_MAX_ATTEMPTS * POLL_INTERVAL_MS) / 1000}秒)`,
    );
  }

  /** 发起 HTTP 请求并解析 JSON;非 2xx 抛出带响应体摘要的错误(与 Python 节点行为一致) */
  private async httpJson(
    url: string,
    opts: {
      method: 'POST' | 'GET';
      headers: Record<string, string>;
      body?: unknown;
    },
  ): Promise<any> {
    const resp = await fetch(url, {
      method: opts.method,
      headers: opts.headers,
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
      signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
    });
    const text = await resp.text();
    if (!resp.ok) {
      throw new Error(`HTTP ${resp.status}: ${text.slice(0, 300)}`);
    }
    try {
      return text ? JSON.parse(text) : {};
    } catch {
      throw new Error(`响应非 JSON: ${text.slice(0, 300)}`);
    }
  }
}
