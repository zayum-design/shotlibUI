/**
 * character-token.util.ts — 分镜提示词「角色令牌」解析 + 对白区域保护（后端）
 *
 * ## 为什么有这层
 * 片段生成的分镜提示词里，角色标记过去完全依赖 LLM 自己拼装嵌套标记
 * `【角色:名】（年龄，【形象照:名】）`——嵌套结构容易漏标/错标/写歪，
 * 且「年龄+形象照」注释写在【】之外，代码无法用一次匹配切出整块标记。
 *
 * 新契约（由片段生成系统提示词规定）：角色在**本 episode 内首次出现**时，
 * LLM 输出一个**被特殊符号原子包裹**的扁平令牌：
 *
 *   @角色:程晨(29岁,程晨-常规照)@
 *
 * 系统据此**确定性**还原成「头像标记 + 形象照标记」，LLM 不再拼装嵌套标记。
 *
 * ## 兼容策略（硬要求）
 * - 提示词只教新令牌一种写法；
 * - **解析层同时认新老两种格式**：新令牌先转成老格式
 *   `【角色:@<role character-id="X">名</role>】（年龄，【形象照:照名】）`，
 *   再交给既有解析链（replaceCharacterAndSceneMarkers 的【…】保护 + 裸名替换）处理——
 *   即**单一解析链**，老数据（存量片段、校验修改路径）行为不变。
 *
 * ## 对白保护
 * `{对白}` 是台词原文（要送配音/字幕），任何标记都不得注入其中。
 * 存量数据里台词已被塞进标签，本模块提供「整段占位保护」让新产出干净。
 *
 * ⚠ 与前端同名实现（app/creator/src/shared/utils/characterTokenUtils.ts）保持同一语法，
 * 改一处必须同步另一处（各有单测覆盖，用例同源）。
 */

/** 角色令牌解析结果 */
export interface ParsedCharacterToken {
  /** 角色名（逐字取自角色清单） */
  name: string;
  /** 年龄（如「29岁」「年龄未知」），可能为空 */
  age: string;
  /** 形象照名（逐字取自该角色清单），可能为空 */
  portraitName: string;
}

/** 令牌解析需要的最小角色信息（只要 id + name，跨模块可复用） */
export interface CharacterTokenRef {
  id: string;
  name: string;
}

/** 令牌解析结果 + 未能匹配到清单角色的令牌（用于告警，不静默） */
export interface ConvertCharacterTokensResult {
  text: string;
  /** 未在清单中找到的令牌原文（已降级为纯文本） */
  unresolved: string[];
}

/**
 * 角色令牌正则：@角色:xxx@ / @角色：xxx@
 * - 前缀「角色」后跟全角或半角冒号
 * - 内容非贪婪到下一个 @（标记内部不允许再出现 @）
 * - 长度上限 200，防止 LLM 漏写收尾 @ 时把整段正文吞进来
 */
/**
 * 年龄阶段后缀（与前端 workflowStore.script.ts 的 AGE_STAGES 同源）
 *
 * 用途：**基名兜底**。LLM 常把清单里**没有**年龄阶段的角色擅自加后缀
 * （实测：清单里是「村妇甲」，IR 写成「村妇甲-青年」）→ 按全名查不到角色
 * → 角色拿不到 id → 头像/形象照无法绑定、不会作为参考图提交。
 */
export const AGE_STAGE_SUFFIXES = ['童年', '少年', '青年', '中年', '晚年', '老年', '成年'];

/**
 * 去掉角色名里的年龄阶段后缀，返回**基名**。
 * 兼容新格式「本名-年龄段」与旧格式「本名（年龄段）」；无后缀原样返回。
 */
export function stripAgeStageSuffix(name: string): string {
  if (!name) return name;
  for (const stage of AGE_STAGE_SUFFIXES) {
    const suffix = `-${stage}`;
    if (name.endsWith(suffix)) return name.slice(0, -suffix.length);
  }
  const m = name.match(/^(.*?)[（(](童年|少年|青年|中年|晚年|老年|成年)[）)]$/);
  return m ? m[1] : name;
}

/**
 * 按名字查角色 id：先精确匹配，再按**基名**兜底。
 *
 * 基名兜底的原因：IR 可能给清单里没有年龄阶段的角色擅自加「-青年」等后缀，
 * 精确匹配失败会让该角色拿不到 id → 头像/形象照绑定丢失 → 参考图不提交。
 */
export function lookupCharacterId(
  byName: Map<string, string>,
  name: string,
): string | undefined {
  const direct = byName.get(name) || byName.get(name.trim());
  if (direct) return direct;
  const base = stripAgeStageSuffix(name);
  if (base !== name) {
    const hit = byName.get(base) || byName.get(base.trim());
    if (hit) return hit;
  }
  return undefined;
}

/**
 * 主体标记里的**全角冒号 → 半角冒号**归一（2026-11-13）。
 *
 * ## 为什么
 * 主体标记有四种：`【角色:名】` / `【场景:名】` / `【道具:名】` / `【形象照:名】`。
 * 提示词模板写的是半角冒号，但 **LLM 经常写成全角「：」**（中文标点习惯）。
 * 而解析链（collectEpisodeSubjects / replaceCharacterAndSceneMarkers）历史上只认半角
 * ⇒ 全角标记全部匹配不上：
 * - 【道具：请柬】收不进主体清单 ⇒ 道具主体从「主体清单」里消失、道具图不提交；
 * - 【角色：xxx】/【场景：xxx】拿不到 character-id / scene-id ⇒ 前端渲染不出标签。
 *
 * 线上验收项目实测（2026-11-13）：`【道具：` 全角 2 处 / 半角 0 处 —— 道具全丢。
 *
 * ## 做法
 * 解析链**统一按半角**处理：所有入口先跑一遍本函数归一，下游解析器只认一种形态。
 *
 * 与前端同名实现（app/creator/src/shared/utils/characterTokenUtils.ts）保持同一语义，
 * 改一处必须同步另一处。
 */
export function normalizeSubjectMarkerColons(text: string): string {
  if (!text) return text;
  // 只动主体标记的冒号；`【分镜1 | 9s】` 之类不动
  return text.replace(/【(角色|场景|道具|形象照)：/g, '【$1:');
}

const CHARACTER_TOKEN_RE = /@角色[:：]([^@]{1,200}?)@/g;

/** 未闭合的令牌（LLM 漏写收尾 @）：@角色:xxx —— 降级处理时用 */
const UNCLOSED_CHARACTER_TOKEN_RE = /@角色[:：]([^@\n]{1,200})/g;

/**
 * 剥掉形象照名里混入的标记壳，只取纯名。
 * LLM 可能把 `【形象照:程晨-常规照】` 或 `@<portrait ...>程晨-常规照</portrait>`
 * 原样塞进令牌的第三段，这里统一剥壳。
 */
function stripPortraitShell(raw: string): string {
  return raw
    .replace(/【形象照[:：]([^】]*)】/g, '$1')
    .replace(/@<portrait(?:\s+[^>]*)?>([\s\S]*?)<\/portrait>/g, '$1')
    .replace(/<[^>]*>/g, '')
    .trim();
}

/**
 * 年龄占位词：非人类角色在清单里的年龄可能写「不适用」「未知」。
 * 2026-12-01 起计入年龄——此前单段令牌 `名(不适用)` 会被判成形象照名，
 * 前端拿「不适用」去找形象照。⚠ 与前端同名实现
 * （app/creator/src/shared/utils/characterTokenUtils.ts）保持同一语义，改一处必须同步另一处。
 */
const AGE_PLACEHOLDERS = ['年龄未知', '不适用', '未知'];

/**
 * 判断一段文本是不是「年龄」而不是「形象照名」。
 * 规则（解析器定，不依赖 LLM 自觉）：含「岁」，或等于年龄占位词 → 年龄。
 */
function looksLikeAge(text: string): boolean {
  const t = text.trim();
  if (!t) return false;
  return t.endsWith('岁') || AGE_PLACEHOLDERS.includes(t);
}

/**
 * 解析令牌内容体（如 `程晨(29岁,程晨-常规照)`）。
 *
 * 消歧规则：
 * - 先把结尾的括号段切出来（全角/半角都认）；没有括号段 → 整体是角色名
 * - 括号内按逗号切（全角/半角都认）：
 *   - ≥2 段 → 首段=年龄、末段=形象照名（中间段忽略）
 *   - 1 段 → 含「岁」或等于「年龄未知」判为年龄，否则判为形象照名
 *   - 0 段（空括号）→ 年龄与形象照都为空
 *
 * @param body 令牌内容体（不含 `@角色:` 前缀与收尾 `@`）
 * @returns 解析结果；内容为空/无法解析时返回 null
 */
export function parseCharacterTokenBody(body: string): ParsedCharacterToken | null {
  if (!body) return null;
  let rest = body.trim();

  // 切出结尾的括号段：程晨(29岁,程晨-常规照) → name=程晨, inner=29岁,程晨-常规照
  let name = rest;
  let inner = '';
  const parenMatch = rest.match(/^(.*?)[（(]([^（）()]*)[）)]\s*$/);
  if (parenMatch) {
    name = parenMatch[1].trim();
    inner = parenMatch[2].trim();
  }
  if (!name) return null;

  let age = '';
  let portraitName = '';
  if (inner) {
    const parts = inner
      .split(/[,，]/)
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
    if (parts.length >= 2) {
      age = parts[0];
      portraitName = stripPortraitShell(parts[parts.length - 1]);
    } else if (parts.length === 1) {
      if (looksLikeAge(parts[0])) {
        age = parts[0];
      } else {
        portraitName = stripPortraitShell(parts[0]);
      }
    }
  }

  return { name, age, portraitName };
}

/**
 * 把文本中的角色令牌转成**老格式**（既有解析链的输入形态）：
 *   【角色:@<role character-id="X">名</role>】（年龄，【形象照:照名】）
 *
 * - 角色在清单中 → 带 character-id 的标签形态；
 * - 角色不在清单（临时角色/名字写错）→ 降级为纯文本 `名（年龄，照名）`，
 *   并记入 unresolved（调用方负责告警，不静默丢弃）；
 * - 没有形象照 → 不写【形象照:】段；
 * - 没有年龄 → 不写括号段。
 *
 * @param text 原始文本
 * @param characters 角色清单（id + name）
 */
export function convertCharacterTokens(
  text: string,
  characters: CharacterTokenRef[],
): ConvertCharacterTokensResult {
  if (!text || !text.includes('@角色')) {
    return { text: text || '', unresolved: [] };
  }

  // 名称 → id 映射（去空白容错，与 characterMap 口径一致）
  const byName = new Map<string, string>();
  for (const c of characters || []) {
    if (!c?.name) continue;
    byName.set(c.name, c.id);
    byName.set(c.name.trim(), c.id);
  }

  const unresolved: string[] = [];

  const converted = text.replace(CHARACTER_TOKEN_RE, (m, body: string) => {
    const parsed = parseCharacterTokenBody(body);
    if (!parsed) return m;
    const charId = lookupCharacterId(byName, parsed.name);
    if (!charId) {
      // 不在清单：降级为纯文本（无图可关联，保留年龄/形象照名供人工辨识）
      unresolved.push(m);
      const tail = parsed.portraitName
        ? `${parsed.age ? `${parsed.age}，` : ''}${parsed.portraitName}`
        : parsed.age;
      return tail ? `${parsed.name}（${tail}）` : parsed.name;
    }
    const head = `【角色:@<role character-id="${charId}">${parsed.name}</role>】`;
    if (!parsed.age && !parsed.portraitName) return head;
    const inner = [
      parsed.age,
      parsed.portraitName ? `【形象照:${parsed.portraitName}】` : '',
    ]
      .filter(Boolean)
      .join('，');
    return `${head}（${inner}）`;
  });

  // 兜底：LLM 漏写收尾 @ 的残缺令牌 → 剥掉前缀按纯文本处理（不留可见乱码）
  const cleaned = converted.replace(
    UNCLOSED_CHARACTER_TOKEN_RE,
    (m, body: string) => {
      const parsed = parseCharacterTokenBody(body);
      if (!parsed) return m;
      unresolved.push(m);
      const tail = parsed.portraitName
        ? `${parsed.age ? `${parsed.age}，` : ''}${parsed.portraitName}`
        : parsed.age;
      return tail ? `${parsed.name}（${tail}）` : parsed.name;
    },
  );

  return { text: cleaned, unresolved };
}

/**
 * 对白区域 `{…}` 的占位保护。
 *
 * 对白是台词原文（送配音/字幕），任何标记都不得注入其中。
 * 保护方式：整段替换成 `__※N※__` 占位符，替换链跑完后原样还原。
 *
 * 匹配规则：`{` 到同行下一个 `}` 之间（不含换行）——台词不跨行，
 * 避免把跨大段的 `{`/`}`（如 JSON 片段）误当台词。
 */
export function protectDialogueSegments(text: string): {
  text: string;
  segments: string[];
} {
  const segments: string[] = [];
  if (!text) return { text: text || '', segments };
  const out = text.replace(/\{[^{}\n]*\}/g, (m) => {
    segments.push(m);
    return `__※${segments.length - 1}※__`;
  });
  return { text: out, segments };
}

/**
 * 还原对白占位符（protectDialogueSegments 的逆操作）。
 * 用函数形式回填，避免 `$` 被当作替换模式。
 */
export function restoreDialogueSegments(text: string, segments: string[]): string {
  if (!text || !segments?.length) return text;
  return text.replace(/__※(\d+)※__/g, (m, idx: string) => {
    const seg = segments[Number(idx)];
    return seg !== undefined ? seg : m;
  });
}

/**
 * 对白内的标记剥壳：把 `{…}` 里被注入（或 LLM 误写）的标记剥回纯文本。
 *
 * 对白保护只保证「我们不往里注入」；LLM 自己往台词里写标记属于违约，
 * 这里在数据生产侧一并剥干净，存库台词保持纯文本。
 */
export function stripMarkersInDialogue(text: string): string {
  if (!text || !text.includes('{')) return text;
  return text.replace(/\{[^{}\n]*\}/g, (seg) =>
    seg
      .replace(/@<role(?:\s+[^>]*)?>([^<]*)(?:<img[^>]*>)?<\/role>/g, '$1')
      .replace(/[@#]<scene(?:\s+[^>]*)?>([^<]*)(?:<img[^>]*>)?<\/scene>/g, '$1')
      .replace(/@<portrait(?:\s+[^>]*)?>([^<]*)(?:<img[^>]*>)?<\/portrait>/g, '$1')
      .replace(/【角色[:：]([^】]*)】/g, '$1')
      .replace(/【场景[:：]([^】]*)】/g, '$1')
      .replace(/【形象照[:：]([^】]*)】/g, '$1')
      .replace(/【道具[:：]([^】]*)】/g, '$1'),
  );
}
