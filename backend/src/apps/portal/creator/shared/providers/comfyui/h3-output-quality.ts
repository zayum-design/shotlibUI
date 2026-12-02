/**
 * H3 skill/direct 共用输出质量门(厂商层)。
 * 台词按输入条目一对一消费,保留 voiceover/openEnded 元数据;普通可见台词不套用画外音规则。
 */
import {
  validateH3SkillOutput,
  type H3SkillMode,
} from './h3-skill/prompt-builder';
import {
  extractOpenH3CharacterPictureRoles,
  normalizeOpenH3DialogueLanguage,
  splitGroundedClauses,
  type GroundedSpeech,
  type OpenH3DialogueLine,
  type OpenH3VoiceSource,
} from './openh3/openh3-client';

export interface OpenH3DirectDialogueMetrics {
  lockedCount: number;
  verbatimCount: number;
  missingCount: number;
  duplicateCount: number;
  markerLeakCount: number;
  unlockedCount: number;
  /** 锁定清单之外、但能溯源到源提示词口播的 <d> 数(放行,仅报数) */
  groundedCount: number;
  malformedDialogueTagCount: number;
  bareLanguageTagCount: number;
  voiceoverCount: number;
  voiceoverInvalidCount: number;
  musicContradictionCount: number;
  subjectInvalidCount: number;
  speakerInvalidCount: number;
  semanticInvalidCount: number;
  semanticSkipCount: number;
  /** 角色→参考图绑定错误数(direct 专属;见 validateSourcePictureBindings) */
  pictureBindingInvalidCount: number;
  /** 牌面点数/花色与源不符的错误数(direct 专属) */
  cardFactInvalidCount: number;
  /** 可解析出角色的 Subject 数(宽口径别名;仅报数,不参与拒收) */
  aliasSubjectCount: number;
  /** detailed_description 里缺少 <Subject N> 紧邻绑定的具名引用数(仅报数) */
  subjectTagMissingCount: number;
  /** 宽口径别名歧义跳过数(仅报数) */
  aliasSkipCount: number;
}

export interface OpenH3DirectInspection {
  invalid: string | null;
  metrics: OpenH3DirectDialogueMetrics;
  /** 新增语义检查的保守跳过原因;不放宽原有结构/台词/音频校验 */
  skipReasons: string[];
}

export interface H3OutputQualityOptions {
  mode: H3SkillMode;
  text: string;
  dialogue: OpenH3DialogueLine[];
  pictureCount: number;
  /**
   * 独立参考音频数(仅 r2v 的 ref_audios)。缺省=不校验音频引用(存量调用方零改动);
   * 传入时越界的 <Audio N> 判为幻觉引用——提示词点名了不存在的音频槽位。
   */
  audioCount?: number;
  /** direct 传入原始提示词以启用源语义校验;skill/旧调用缺省时行为不变 */
  sourcePrompt?: string;
  /**
   * 源文可溯口播索引(见 extractGroundedSpeech):锁定清单之外的 <d> 若能溯源到源提示词,
   * 视为剧本分解以散文写就的台词,不算「新增语音」。缺省=不启用,行为与旧调用一致。
   */
  groundedSpeech?: GroundedSpeech;
}

interface MatchedDialogue {
  input: OpenH3DialogueLine;
  start: number;
  end: number;
}

// 只统一等价全半角标点,文字与空白仍严格比较;避免模型把「！」写成「!」引发无效重试
const DIALOGUE_PUNCTUATION_MAP: Record<string, string> = {
  '！': '!',
  '？': '?',
  '，': ',',
  '。': '.',
  '：': ':',
  '；': ';',
  '（': '(',
  '）': ')',
};
const normalizeDialoguePunctuation = (text: string): string =>
  text.replace(/[！？，。：；（）]/g, (punctuation) => DIALOGUE_PUNCTUATION_MAP[punctuation]);
/**
 * 锁定台词的匹配键。
 *
 * 归一两级:
 * ① 全半角标点等价(！↔! 等);
 * ② **末尾标点有无等价** —— 模型写 `<d>录音我放你门口了。明天,你自己听。</d>`
 *    而源文锁定台词是「录音我放你门口了。明天,你自己听」(无句末句号)时,
 *    末尾句号差异被当成"逐字不符"→ 整片段重试全失败
 *    (stable 2026-11-15 实测:同一句台词因模型补了个句号被判逐字缺失)。
 *    台词**内容**仍逐字比较 —— 改词仍会被拒。
 */
const dialogueKey = (language: string, text: string): string =>
  JSON.stringify([
    language,
    normalizeDialoguePunctuation(text).replace(/[.!?:;,]+$/, ''),
  ]);

/** 仅去掉成对装饰引号;原文带引号时由调用方优先按 raw 匹配 */
function stripPairedDialogueQuotes(raw: string): string {
  const text = (raw || '').trim();
  for (const [left, right] of [['"', '"'], ["'", "'"], ['「', '」'], ['『', '』']]) {
    if (text.startsWith(left) && text.endsWith(right) && text.length >= 2) {
      return text.slice(1, -1);
    }
  }
  return text;
}

/**
 * 「源文可溯」判定:模型多写的 <d> 必须能在源提示词里找到对应的小句序列。
 *
 * 口径(2026-11-13 复核后定稿):
 * - <d> 文本按标点切成小句,小句序列必须是源文小句序列的**连续片段**;
 * - 每个源文小句位置只认领一次 —— 同一句被模型写两遍算重复,不再放行;
 * - 引号/花括号里的独立区域(「「嗯」」这类嵌在句子中间的口播)单独计数;
 * - 「XX:」说话人前缀允许剥掉再比对,但前缀必须确实来自源文,否则是模型注入的内容。
 */
interface GroundedMatchState {
  /** 已认领的源文小句下标 */
  usedClauses: Set<number>;
  /** 已认领的独立区域下标 */
  usedRegions: Set<number>;
}

/** 拆出「罗大鹏：」这类说话人前缀(模型偶尔把说话人写进 <d> 内);无前缀返回 null */
const splitGroundedSpeakerPrefix = (text: string): { prefix: string; rest: string } | null => {
  const m = text.match(/^([^:：\n]{1,12})[：:]\s*([\s\S]+)$/);
  if (!m) return null;
  return { prefix: m[1].trim(), rest: m[2] };
};

/**
 * 判断一条锁定清单之外的 <d> 是否「源文可溯」,命中即认领对应的源文位置。
 *
 * 判定:<d> 文本切成的小句序列,必须是源文小句序列(或某个独立区域的小句序列)的连续片段。
 * 逐小句比较,任一小句对不上即失败 —— 「晚上」这种碎片无法冒充「晚上饭局改八点」。
 */
/** grounded 命中信息 */
interface GroundedMatch {
  /** 命中的源文小句下标(区域命中为 -1) */
  clauseIndex: number;
  /** 命中的独立区域下标(小句命中为 -1) */
  regionIndex: number;
  /** 命中的源文小句是否处于画外音语境 */
  voiceover: boolean;
}

function matchGroundedSpeech(
  tagText: string,
  grounded: GroundedSpeech | undefined,
  state: GroundedMatchState,
): GroundedMatch | null {
  if (!grounded) return null;
  const candidates = [tagText];
  // 说话人前缀:模型偶尔把「罗大鹏:」写进 <d> 内(H3 规范要求说话人 ID 在 <d> 外),
  // 这种形态剥掉前缀后再比对;前缀必须确实来自源文、且至少 2 字,
  // 否则视为模型注入内容(单字前缀如「晚:」会在源文里到处出现,不能作为可信依据)。
  const split = splitGroundedSpeakerPrefix(tagText);
  if (
    split &&
    split.prefix.length >= 2 &&
    grounded.source &&
    grounded.source.includes(split.prefix)
  ) {
    candidates.push(split.rest);
  }
  for (const candidate of candidates) {
    const tagClauses = splitGroundedClauses(candidate);
    if (!tagClauses.length) continue;
    // ① 独立区域(引号/花括号):整条区域只认领一次
    for (let i = 0; i < grounded.regions.length; i++) {
      if (state.usedRegions.has(i)) continue;
      const regionClauses = splitGroundedClauses(grounded.regions[i]);
      if (regionClauses.length !== tagClauses.length) continue;
      if (!regionClauses.every((c, k) => c === tagClauses[k])) continue;
      state.usedRegions.add(i);
      return { clauseIndex: -1, regionIndex: i, voiceover: false };
    }
    // ② 源文小句的连续片段:逐位置认领,同一位置不重复使用。
    //    **首小句必须带口播证据**(含说话动词 / 来自引号花括号):
    //    否则纯叙述、样板句(「保持面部特征稳定一致」)、全局禁止项(「禁止任何字幕」)
    //    都能被模型当成台词写进 <d> 放行 —— 「禁止新增语音」这道闸门会被削弱成
    //    「模型可以说源提示词里出现过的任何字」(2026-11-14 复核发现)。
    for (let i = 0; i + tagClauses.length <= grounded.clauses.length; i++) {
      let ok = true;
      for (let k = 0; k < tagClauses.length; k++) {
        const pos = i + k;
        if (state.usedClauses.has(pos)) { ok = false; break; }
        const c = grounded.clauses[pos];
        if (c.text !== tagClauses[k] && c.alt !== tagClauses[k]) { ok = false; break; }
      }
      if (!ok) continue;
      if (!grounded.clauses[i].spoken) continue;
      for (let k = 0; k < tagClauses.length; k++) state.usedClauses.add(i + k);
      return {
        clauseIndex: i,
        regionIndex: -1,
        voiceover: !!grounded.clauses[i].voiceover,
      };
    }
  }
  return null;
}

/**
 * 认领「锁定台词」对应的源文独立区域:
 * 锁定台词本身来自源文的花括号,若不认领,同一条源文台词可以被 locked 命中一次、
 * 再被 grounded 放行一次 ⇒ 同一句在片里被念两遍而门不报重复。
 */
function consumeGroundedRegion(
  state: GroundedMatchState,
  grounded: GroundedSpeech | undefined,
  tagText: string,
): void {
  if (!grounded) return;
  const tagClauses = splitGroundedClauses(tagText);
  if (!tagClauses.length) return;
  for (let i = 0; i < grounded.regions.length; i++) {
    if (state.usedRegions.has(i)) continue;
    const regionClauses = splitGroundedClauses(grounded.regions[i]);
    if (regionClauses.length !== tagClauses.length) continue;
    if (!regionClauses.every((c, k) => c === tagClauses[k])) continue;
    state.usedRegions.add(i);
    return;
  }
}

/**
 * 内心独白/非剧情旁白的声源标记片段(不含捕获与边界)。
 * 与 off-screen/unseen 声源等价(都是「不会与可见角色口型同步」的安全标记),
 * 且更进一步:non-diegetic = 不在剧情世界里,天然无口型、不占环境声源。
 * 官方与本项目护栏(overlay-voiceover-guard.md 规则7)都写 non-diegetic narration / inner voice。
 * 注意:不含裸 narrator/narration —— 那可能是「unseen narrator」(外部画外音),由 unseenVoice 覆盖。
 */
const NARRATION_MARKER_SRC =
  'non-diegetic[\\s\\S]{0,40}?(?:narration|voice|narrator)' +
  '|(?:inner|internal)[\\s\\S]{0,20}?(?:voice|monologue|thoughts?|narration)';

/**
 * 模型输出的 <d> 之前是否带了画外音声源标记
 * (grounded 放行路径专用:源文把这段标成画外音时,模型必须按画外音写,
 *  否则可见角色会替画外音开口 → 口型代说)。
 */
function hasOffscreenMarkerBefore(text: string, tagStart: number): boolean {
  const before = text.slice(Math.max(0, tagStart - 240), tagStart);
  return (
    /in an off-screen voice(?:over)?/i.test(before) ||
    /\b(?:unseen|off-screen|offscreen|unshown)\b[\s\S]{0,60}?\b(?:voice|announcer|speaker|narrator)\b/i.test(before) ||
    new RegExp(`\\b(?:${NARRATION_MARKER_SRC})\\b`, 'i').test(before)
  );
}

/**
 * 段标题正则:兼容**装饰型段头**(2026-11-22 复审 MEDIUM-2)
 *
 * 背景:`validateH3SkillOutput` 用子串匹配 `t.includes('overall_soundscape:')`,
 * 而 `section()` 用行首锚定 `^overall_soundscape:` —— 两门严格度不一致时,
 * `### **overall_soundscape:**` 这类带装饰的段头**过得了字段门、取不到段**,
 * 于是新门拒收并报「缺少实质环境音」(段其实存在),报错把排障引向错方向。
 * 且现役 direct 路径**没有自愈器**(自愈只在 brief 的 degraded 分支调用),
 * 命中即 3 轮重试后 IR 硬失败。
 *
 * 口径与自愈器一致(`openh3-client.ts` 的 `rescueOpenH3RejectedWritten` 第 2 项
 * 专门去 `### **x:**` 装饰):段头允许 `###`/`**` 装饰。
 */
function sectionHeaderPattern(name: string): string {
  return `^[ \\t]*(?:#{1,6}[ \\t]*)?(?:\\*\\*)?[ \\t]*${name}[ \\t]*:(?:\\*\\*)?[ \\t]*\\n?`;
}

function section(text: string, name: string, nextName?: string): string {
  // 同时兼容「name:\n内容」与「name: 同行内容」两种形态,以及装饰型段头
  const startMatch = text.match(new RegExp(sectionHeaderPattern(name), 'm'));
  if (!startMatch || startMatch.index === undefined) return '';
  const start = startMatch.index + startMatch[0].length;
  if (!nextName) return text.slice(start).trim();
  const rest = text.slice(start);
  const endMatch = rest.match(new RegExp(sectionHeaderPattern(nextName), 'm'));
  return (endMatch && endMatch.index !== undefined ? rest.slice(0, endMatch.index) : rest).trim();
}

/**
 * 取「本项目六段结构里最后一段」(non_diegetic_music)的正文,只取**首段**。
 *
 * 背景(2026-11-21):H3 模型的 non_diegetic_music 段之后常跟一段「尾声废话」
 * (「The video maintains a consistent visual style throughout...」)。旧写法
 * `section(text, 'non_diegetic_music')` 不传 nextName → 取到**文末**,尾声被并进
 * 该段 → `music.trim() === 'N/A'` 判定失效(实测 23 条 dev / 4 条 stable 产物),
 * 配乐语义冲突门(musicContradiction)因此走错分支:该拒的放行、该放的拒。
 *
 * 口径与自愈器一致(rescueOpenH3RejectedWritten 第 6 项「non_diegetic_music 段
 * 只保留首段」):空行分段,取第一段。
 */
function sectionFirstParagraph(text: string, name: string): string {
  const full = section(text, name);
  if (!full) return '';
  const paraEnd = full.search(/\n[ \t]*\n/);
  return (paraEnd >= 0 ? full.slice(0, paraEnd) : full).trim();
}

/**
 * 音频业务口径:归一 + 校验(2026-11-22 复审 HIGH-3 引入,四条 IR 路径共用)
 *
 * 业务铁律(唯一事实源:前端 VIDEO_PROMPT_SUFFIX + EPISODE_GENERATION.md §符号规范):
 * - **禁止模型生成背景音乐** —— 背景音乐由后期统一配轨,模型生成的配乐与整集混音冲突;
 * - **环境音必须有** —— 情绪与氛围由环境音效与对白承载。
 *
 * 为何配乐段用「机械归一」而不是「拒收」:
 * official 后端(MiniMax 云端 Context-IR)按官方指南**必然**写配乐(实测 1852 条产物里
 * 73 条写了真实配乐,全部来自 official)——若用拒收,该后端将完全不可用。
 * 归一是确定性的、零误拒的,且与既有自愈器口径一致
 * (`rescueOpenH3RejectedWritten` 第 6 项本就只保留 non_diegetic_music 段首段、
 *  裁掉其后的尾声废话)。
 */
export interface H3AudioProtocolResult {
  /** 归一后的文本(配乐段已强制为 N/A) */
  text: string;
  /** 环境音段缺少实质内容时的错误信息(非空即拒) */
  invalid: string | null;
  /** 配乐段是否被归一过(用于日志) */
  musicNormalized: boolean;
}

/**
 * 把 `non_diegetic_music` 段正文强制归一为 `N/A`,并校验环境音段是否有实质内容。
 *
 * 归一范围:该段正文到**下一个段标题或文末**(六段结构里它是末段;其后的散文尾巴
 * 是模型追加的「尾声废话」,一并裁掉——与自愈器既有口径一致)。
 */
export function normalizeAndCheckH3Audio(text: string): H3AudioProtocolResult {
  const src = text || '';
  let out = src;
  let musicNormalized = false;
  const m = src.match(new RegExp(sectionHeaderPattern('non_diegetic_music'), 'm'));
  if (m && m.index !== undefined) {
    const start = m.index + m[0].length;
    const rest = src.slice(start);
    // 段正文终点:下一个段标题(装饰型兼容)或文末
    const nextHeader = rest.match(
      /^[ \t]*(?:#{1,6}[ \t]*)?(?:\*\*)?[ \t]*[A-Za-z_][A-Za-z0-9_ ]{0,30}[ \t]*:(?:\*\*)?/m,
    );
    const end = nextHeader && nextHeader.index !== undefined ? nextHeader.index : rest.length;
    const body = rest.slice(0, end).trim();
    if (body !== 'N/A') {
      out = src.slice(0, start) + 'N/A\n' + rest.slice(end);
      musicNormalized = true;
    }
  }
  const soundscape = section(out, 'overall_soundscape', 'non_diegetic_music');
  const invalid = soundscapeHasContent(soundscape)
    ? null
    : 'overall_soundscape 缺少实质环境音(不得为空或仅写无信息量的占位底噪)';
  return { text: out, invalid, musicNormalized };
}

function sourcePattern(source: OpenH3VoiceSource): RegExp {
  switch (source) {
    case 'outside_door':
      // 原样保留:前缀全部可选 ⇒ 裸 "door" 也命中("the front door" 里的 door 段也能命中)。
      // 收紧过(要求方位词)反而误杀一条正确稿子 —— 已用新旧逐条对比(279 条真实响应)验证。
      return /(?:out|beyond|on) the other side of|(?:from |through )?(?:outside |beyond )?(?:the )?(?:closed |locked )?door|doorway|threshold/i;
    case 'phone':
      return /phone|receiver|handset|earpiece/i;
    case 'loudspeaker':
      return /loudspeaker|amplified|speaker system|broadcast|PA system|\bPA\b|intercom/i;
    case 'narration':
      // 除学术写法外,也接受「off-screen」这类直白表述:
      // 模型常写「a distant breathy off-screen murmur drifts faintly through the room」,
      // 语义与源文「画外音从很远的地方飘来」完全对应,
      // 只认 narration/narrator/non-diegetic 会把正确稿子连续拒收
      // (stable 2026-11-15 实测)。
      return /non-diegetic|narration|narrator|inner (?:voice|monologue|thought)|internal monologue|voice.?over|off-screen|offscreen/i;
    default:
      return /voice|sound/i;
  }
}

function validateVoiceoverMatch(
  text: string,
  match: MatchedDialogue,
): string[] {
  const issues: string[] = [];
  const input = match.input;
  const voiceover = input.voiceover!;
  const shotStart = Math.max(0, text.lastIndexOf('[Shot ', match.start));
  const shotEnd = text.indexOf('[Shot ', match.end);
  const shot = text.slice(shotStart, shotEnd >= 0 ? shotEnd : text.length);
  const before = text.slice(shotStart, match.start);
  // 权威标记是「in an off-screen voiceover」这个短语本身(官方 H3 指南的固定句式),
  // 说话动词允许任意变体(shouts/yells/calls/speaks…):
  // 护栏写的是「says … 等动词变体」,但门此前只认 says/announces/intones/declares 四个,
  // 模型写 shouts/yells 就被判「缺固定句式」→ 整片段重试十几次全失败
  // (stable 2026-11-14 片段14 实测:模型输出完全正确,却被门连续拒收)。
  // 画外音的声源标记:官方固定句式「in an off-screen voiceover」**或**等价的
  // 「an unseen … voice (Sx) shouts from outside the door」写法。
  // 官方句式只是建议写法,模型常写 unseen/off-screen 声源(语义完全正确);
  // 真正保证"画外音不与可见角色口型同步"的是紧随其后的**全员闭嘴声明**(另有校验),
  // 不该因为少一个固定英文短语就把整份稿子连续拒收
  // (stable 2026-11-14 片段14:同一段文本模型写了 3 种等价句式,3 次尝试全被拒)。
  // 锚点必须用**关键词位置**而不是 match.index:
  // 前缀 [^.]{0,200} 是贪婪的,match.index 会落在整句开头(常为 0),
  // 于是「锚点句自己是否挂了 <Subject N>」完全不被检查 —— 防代说检查静默失效
  // (2026-11-14 复核发现:可见角色被挂在画外音台词上仍被放行)。
  // 正则改用有界 [\s\S] 窗口(允许跨句),避免 "Mr."/"S1." 之类缩写切断窗口。
  // 用 d 标志拿**组内位置**:前缀是惰性的,match.index 恒为 0(整段都成了前缀),
  // 关键词的真实位置只有 match.indices[1][0] 才是准的。
  const offscreen = before.match(/[\s\S]{0,240}?\b(in an off-screen voice(?:over)?)\b/id);
  // unseen/off-screen 必须**修饰声源名词**(voice/announcer/speaker/narrator),
  // 否则「a shape, unseen but heavy, shifts near the door; the wind voice…」会被误认
  const unseenVoice = before.match(
    /[\s\S]{0,240}?\b(unseen|off-screen|offscreen|unshown)\b[\s\S]{0,60}?\b(?:voice|announcer|speaker|narrator)\b/id,
  );
  // 内心独白/非剧情旁白(non-diegetic narration / inner voice)是第三种合法声源标记,
  // 与 off-screen/unseen 声源等价(见 NARRATION_MARKER_SRC 定义)。
  const narrationVoice = before.match(
    new RegExp(`[\\s\\S]{0,240}?\\b(${NARRATION_MARKER_SRC})\\b`, 'id'),
  );
  const voiceAnchor = offscreen || unseenVoice || narrationVoice;
  // 关键词在 before 内的位置(用于取「锚点所在小句」与挑紧邻的 (Sx))
  const anchorKeywordAt = voiceAnchor?.indices?.[1]?.[0] ?? -1;
  if (!voiceAnchor) {
    issues.push('缺少画外音声源标记(in an off-screen voiceover / unseen … voice / non-diegetic narration / inner voice)');
  }
  // 内心独白/非剧情旁白走轻量校验:non-diegetic narration / inner voice 本身已证明
  // 声音不在剧情世界里,天然不与可见角色口型同步、不占环境声源,也无需独立 (Sx)
  // (它是角色自己的思想)。外部画外音(off-screen/unseen 声源)仍需下面的全套校验。
  const isNonDiegeticNarration =
    voiceover.source === 'narration' && !!narrationVoice && !offscreen && !unseenVoice;
  if (isNonDiegeticNarration) {
    return issues;
  }

  // voiceId 取**紧邻声源锚点**的那个 (Sx),不是窗口内最后一个:
  // 锚点后面可能还有可见角色说话("[Shot 1] An unseen voice (S7) … <Subject 1> (S1) …: <d>")
  // ⇒ 取最后一个会拿到可见角色的 (S1) ⇒ 误判「占用可见角色编号」而拒掉正确稿子。
  const ids = [...before.matchAll(/\(S(\d+)\)/g)];
  let voiceId = 0;
  if (ids.length) {
    const anchorAt = anchorKeywordAt >= 0 ? anchorKeywordAt : before.length;
    let best = ids[0];
    let bestDist = Number.POSITIVE_INFINITY;
    for (const cand of ids) {
      const at = cand.index!;
      const dist = anchorAt >= at ? anchorAt - at : at - anchorAt;
      if (dist < bestDist) {
        bestDist = dist;
        best = cand;
      }
    }
    // 只接受锚点前后 120 字内的编号
    voiceId = bestDist <= 120 ? Number(best[1]) : 0;
  }
  if (!voiceId) {
    issues.push('画外音缺少独立 (Sx)');
  } else {
    // 判据:画外音的 (Sx) 不得与**本镜头内可见说话者**的声源编号冲突(这才是真代说)。
    //
    // 旧判据是 H3 指南的编号**约定**(「Sx 必须大于最大 Subject 编号」),不是语义要求:
    //   模型常让只闻其声的画外音角色沿用自己的 Subject 编号
    //   (片段14:<Subject 3> 门外男声用 (S3)),也会顺次编号到 (S3) 而输出里恰好有 <Subject 3>;
    //   按约定判会把完全正确的稿子连续拒收(stable 线上 165 次,2026-11-14)。
    // 防口型代说由另外四条守住:独立 (Sx) / 声源标记 / 全员闭嘴声明 / 不绑定可见 <Subject N>。
    // 可见说话者的声源编号:每个 (Sx) 绑定到它**前面最近的 <Subject N>**
    // (用 "<Subject N> … (Sx)" 宽松匹配会跨说话人误绑:
    //  「<Subject 1>, Li Aiai, sits on the sofa. <Subject 2> (S3) …」会把 (S3) 算到 Subject 1 头上)
    const visibleSpeakerIds = new Set<number>();
    for (const m of text.matchAll(/\(S(\d+)\)/g)) {
      // 只在**同一句**内回看:跨句/跨 section 回看会把
      // subject_definitions 里的「<Subject 1> is the visible person.」
      // 绑到镜头里的画外音 (S2) 上(实测误判)。
      const before = text.slice(Math.max(0, m.index! - 160), m.index!);
      const sentStart = Math.max(
        before.lastIndexOf('.'),
        before.lastIndexOf('!'),
        before.lastIndexOf('?'),
        before.lastIndexOf('\n'),
      );
      const clause = before.slice(sentStart + 1);
      if (/<Subject\s+\d+>/i.test(clause)) visibleSpeakerIds.add(Number(m[1]));
    }
    if (visibleSpeakerIds.has(voiceId)) {
      issues.push(`画外音 (S${voiceId}) 与可见说话者的声源编号冲突`);
    }
  }

  // 说话子句 = 画外音短语**所在的小句**(取其前最近的句末标点之后的文本),
  // 不能用固定 240 字窗口:窗口里往往还含镜头标题的「<Subject 2> Li Aiai.」,
  // 会把「an unseen voice (S6) shouts … in an off-screen voiceover」误判成
  // 「画外音绑定了可见 Subject」(stable 2026-11-14 片段14 实测)。
  if (voiceAnchor && anchorKeywordAt >= 0) {
    // 锚点所在小句 = 关键词之前、切到最近句末标点之后的文本
    const clauseHead = before.slice(0, anchorKeywordAt);
    const sentStart = Math.max(
      clauseHead.lastIndexOf('.'),
      clauseHead.lastIndexOf('!'),
      clauseHead.lastIndexOf('?'),
      clauseHead.lastIndexOf('\n'),
    );
    const speakerClause = clauseHead.slice(sentStart + 1);
    // 画外音的发声子句**不能挂可见 Subject**(否则画面里那个角色会被当成发声人)
    if (/<Subject\s+\d+>/i.test(speakerClause)) {
      issues.push('画外音说话子句绑定了可见 <Subject N>');
    }
  }

  const afterWindow = text.slice(match.end).trimStart().slice(0, 300);
  // 全员闭嘴声明(语义判据,不是字面):
  //   · 覆盖面:「所有/任何可见角色」——允许中间夹修饰词
  //     (实测模型写 "No other visible character's lips move",夹了 "other" 就不被认);
  //   · 闭唇:「嘴唇不动/保持闭合」——closed/still 之外也接受 lips move / lips parted
  //     (模型常写 "no visible character's lips move" 而不用 closed)。
  const hasAllVisible =
    /(?:all|every|no|none of the|any)\b[^.;]{0,24}?(?:visible|on-screen|on camera)\b[^.;]{0,24}?\b(?:character|people|person|face)/i.test(
      afterWindow,
    );
  const hasClosedLips =
    /(?:lips?|mouth)\b[^.;]{0,30}?\b(?:move|closed|still|parted|unmoving|moves)/i.test(afterWindow) ||
    /(?:closed|still)\b[^.;]{0,30}?\b(?:lips?|mouth)\b/i.test(afterWindow);
  if (!(hasAllVisible && hasClosedLips)) {
    issues.push('</d> 后紧邻文本缺少全员闭嘴声明');
  }

  const sourceRe = sourcePattern(voiceover.source);
  if (!sourceRe.test(shot)) issues.push(`当前 Shot 缺少实际声源(${voiceover.source})`);
  const soundscape = section(text, 'overall_soundscape', 'non_diegetic_music');
  // 人声词表要覆盖 roar/shout/yell/cry/scream 等同义写法:
  // 模型写「张爱国's furious male roar booms from outside the front door」也是完整的人声+声源路由,
  // 只认 voice/speech/narration/announcer/caller 会把正确稿子连续拒收
  // (stable 2026-11-14 片段14 实测:因缺单词 "voice" 被判「缺少对应人声与声源路由」)。
  // 词边界必须有:否则 cry 会匹配 crystal(chandelier)、把"根本没有��声"的稿子放行
  const hasVocalSource =
    /\b(?:voice|voices|voiceover|voiceovers|voice-over|voice-overs|speech|narration|narrator|announcer|caller|calls|roar|roars|shout|shouts|yell|yells|cry|cries|scream|screams|bark|barks|whisper|whispers|moan|moans|growl|growls|sing|sings|bellow|bellows|murmur|murmurs|hiss|hisses|respond|responds|address|addresses)\b/i.test(
      soundscape,
    );
  if (!sourceRe.test(soundscape) || !hasVocalSource) {
    issues.push('overall_soundscape 缺少对应人声与声源路由');
  }
  return issues;
}

function musicContradiction(soundscape: string, music: string): boolean {
  const candidates = /background music|non-diegetic music|incidental music|musical score|soundtrack/i;
  const clauses = soundscape.split(/(?<=[.!?])\s+|\b(?:but|however|whereas|while)\b/i);
  let affirmative = 0;
  let negative = 0;
  for (const clause of clauses) {
    if (!candidates.test(clause)) continue;
    // 收音机/电视/电话/现场乐队/点唱机等剧情内音乐与 N/A 不冲突
    if (/radio|television|\bTV\b|phone|band|hall speakers|jukebox|in-world/i.test(clause)) continue;
    if (
      /(?:no|without|not|rather than|instead of|free of|devoid of|lacks?|absence of)\s+(?:\w+\s+){0,4}(?:background music|non-diegetic music|incidental music|musical score|soundtrack)/i.test(clause) ||
      /music (?:is|was)?\s*(?:absent|inaudible|not present)/i.test(clause)
    ) {
      negative++;
    } else {
      affirmative++;
    }
  }
  if (music.trim() === 'N/A') return affirmative > 0;
  return negative > 0;
}

/**
 * 具体声源词表(2026-11-22 复审重整)
 *
 * 设计口径:
 * ① **不用 `\w*` 兜底**。`\w*` 会把 hum→human、cry→crystal、tap→tapestry、
 *    snap→snapshot、bird→birdcage、bark→barkeeper 一并命中,导致「场景描述」
 *    被当成环境音放行(实测 4/11 条漏拒)。改为**逐词条显式列出变形**。
 * ② 变形点前移:把词干写成能接住变形的形式(rattl+e/ed/ing → rattle/rattled/
 *    rattling;whistl+ing → whistle/whistling),避免英文变形丢 e 时接不上。
 * ③ 词表覆盖三库 1852 条真实产物里出现过的全部声源形态,含此前缺失的
 *    hiss/grunt/clack/slap/screech/whistle/roll/bubble/boil/tick/scuff/drag/
 *    clunk/sizzle/fizz/pluck/squeal/pat/plop/shift/fabric/flutter 等
 *    (复审实测 build 库 2 条真实产物因缺 grunt/hiss/fabric 被误拒)。
 */
const CONCRETE_SOUND_WORDS = [
  // 场景自然音
  'wind(?:s|ing)?', 'rain(?:s|es|ed|ing)?', 'storm(?:s|ing)?', 'thunder(?:ing|s)?', 'breez(?:e|es)',
  'water(?:s|es|ed|ing)?', 'stream(?:s|ing)?', 'river(?:s|es|ed|ing)?', 'wave(?:s|es|ed|ing)?', 'surf(?:ing)?', 'sea(?:s|es|ed|ing)?', 'ocean(?:s|es|ed|ing)?',
  'puddle(?:s|es|ed|ing)?', 'pond(?:s|es|ed|ing)?', 'lake(?:s|es|ed|ing)?', 'brook(?:s|es|ed|ing)?', 'creek(?:s|es|ed|ing)?', 'hearth', 'fireplac(?:e|es)',
  'traffic', 'vibrat(?:e|es|ing|ion)', 'friction', 'slid(?:e|es|ing)', 'slide',
  // 火与光
  'fire(?:s|es|ed|ing)?', 'crackl(?:e|es|ed|ings|ing)', 'flame(?:s|es|ed|ing)?', 'campfire(?:s|es|ed|ing)?', 'torches', 'brazier(?:s|es|ed|ing)?',
  // 可动物体(作为声源:纸页翻动/衣料摩擦)
  'paper(?:s|es|ed|ing)?', 'page(?:s|es|ed|ing)?', 'card(?:s|es|ed|ing)?', 'envelope(?:s|es|ed|ing)?', 'curtain(?:s|es|ed|ing)?', 'flag(?:s|es|ed|ing)?', 'cloth(?:s|es|ed|ing)?',
  'fabric', 'garment(?:s|es|ed|ing)?', 'coat(?:s|es|ed|ing)?', 'robe(?:s|es|ed|ing)?', 'skirt(?:s|es|ed|ing)?', 'hair', 'feather(?:s|es|ed|ing)?',
  'leave(?:s|es|ed|ing)?', 'foliage', 'grasse(?:s|es|ed|ing)?', 'branche(?:s|es|ed|ing)?', 'twig(?:s|es|ed|ing)?',
  // 脚步与身体
  'footstep(?:s|es|ed|ing)?', 'footfall(?:s|es|ed|ing)?', 'step(?:s|es|ed|ing)?', 'breath(?:s|es|ed|ing)?', 'breathing', 'gasp(?:s|es|ed|ing)?', 'sigh(?:s|es|ed|ing)?',
  'whisper(?:s|es|ed|ing)?', 'laughter', 'laugh(?:s|es|ed|ing)?', 'cries', 'crying', 'cough(?:s|es|ed|ing)?', 'coughing',
  'grunt(?:s|es|ed|ing)?', 'grunting', 'voice(?:s|es|ed|ing)?', 'voiceover(?:s|es|ed|ing)?', 'voice-over(?:s)?', 'murmur(?:s|es|ed|ing)?', 'murmuring', 'chatter(?:s|es|ed|ing)?', 'chattering',
  'crowd(?:s|es|ed|ing)?', 'snort(?:s|ed|ing)?', 'wheez(?:e|es|ing)?', 'sneez(?:e|es|ing)?',
  'sniff(?:s|ed|ing)?', 'gulp(?:s|ed|ing)?', 'slurp(?:s|ed|ing)?', 'squelch(?:es|ed|ing)?',
  // 器物碰撞/摩擦
  'creak(?:s|ed|ing)?', 'groan(?:s|es|ed|ing)?', 'knock(?:s|es|ed|ing)?', 'knocking', 'thud(?:s|es|ed|ing)?', 'thump(?:s|ed|ing)?',
  'clink(?:s|es|ed|ing)?', 'clatter(?:s|es|ed|ing)?', 'clattering', 'clack(?:s|es|ed|ing)?', 'clacking', 'clunk(?:s|es|ed|ing)?', 'clank(?:s|es|ed|ing)?',
  'clanging', 'jangle(?:s|es|ed|ing)?', 'rattl(?:e|es|ed|ings|ing)',
  'rustl(?:e|es|ed|ings|ing)', 'shatter(?:s|es|ed|ing)?', 'shattering', 'crack(?:s|es|ed|ing)?', 'cracking',
  'snap(?:s|es|ed|ing)?', 'snapped', 'snapping', 'tap(?:s|es|ed|ing)?', 'tapping', 'tapped',
  'scrap(?:e|es|ed|ing)?', 'scratch(?:es|ed|ing)?',
  'squeak(?:s|es|ed|ing)?', 'squeal(?:s|es|ed|ing)?', 'swish(?:es|ed|ing)?',
  'swishing', 'jingle(?:s|es|ed|ing)?', 'jingling', 'bell(?:s|es|ed|ing)?', 'chime(?:s|es|ed|ing)?', 'chiming', 'hum(?:s|es|ed|ing)?', 'humming',
  'buzz(?:es|ed|ing)?', 'buzzing', 'click(?:s|es|ed|ing)?', 'clicking', 'hiss(?:es|ed|ing)?',
  'slap(?:s|es|ed|ing)?', 'slapped', 'slapping', 'screech(?:es|ed|ing)?', 'whistl(?:e|es|ed|ings|ing)',
  'whistle(?:s|es|ed|ing)?', 'roll(?:s|ed|ing)?', 'bubbl(?:e|es|ed|ings|ing)', 'boil(?:s|ed|ing)?',
  'tick(?:s|es|ed|ing)?', 'ticking', 'scuffl(?:e|es|ed|ings|ing)', 'dragg?(?:s|ged|ging)?',
  'sizzl(?:e|es|ed|ings|ing)', 'fizz(?:es|ed|ing)?', 'pluck(?:s|es|ed|ing)?', 'pat(?:s|es|ed|ing)?', 'patting', 'plop(?:s|es|ed|ing)?',
  'shift(?:s|es|ed|ing)?', 'shifting', 'crumpl(?:e|es|ed|ings|ing)', 'crinkl(?:e|es|ed|ings|ing)',
  'flutter(?:s|ed|ing)?', 'flap(?:s|es|ed|ing)?', 'flapping', 'thrash(?:es|ed|ing)?',
  'swat(?:s|ted|ting)?', 'smack(?:s|ed|ing)?', 'slam(?:s|med|ming)?',
  'patter(?:s|ed|ing)?', 'zip(?:s|ped|ping)?', 'zing(?:s|es|ed|ing)?', 'vroom(?:s|ing)?',
  // 动物/生物
  'beeps?|beeping', 'alarm(?:s|es|ed|ing)?', 'siren(?:s|es|ed|ing)?', 'horn(?:s|es|ed|ing)?', 'honk(?:s|es|ed|ing)?', 'chirp(?:s|ed|ing)?',
  'tweet(?:s|ed|ing)?', 'howl(?:s|ed|ing)?', 'yelp(?:s|ed|ing)?', 'whin(?:e|es|ed|ing)',
  'bark(?:s|es|ed|ing)?', 'roars?|roaring', 'shouts?|shouting', 'yell(?:s|es|ed|ing)?',
  'screams?|screaming', 'bellow(?:s|ed|ing)?', 'booms?|booming',
  'rumbl(?:e|es|ed|ing)', 'thunderous', 'shrill', 'harsh', 'gravel(?:ly)?',
  'rasp(?:y|ing)?', 'hoarse', 'cicada(?:s|es|ed|ing)?', 'cricket(?:s|es|ed|ing)?', 'bird(?:s|es|ed|ing)?',
  'chew(?:s|ed|ing)?', 'munch(?:es|ed|ing)?', 'chomp(?:s|ed|ing)?', 'crunch(?:es|ed|ing)?',
  // 剧情内音源
  'radio', 'television(?:s|es|ed|ing)?', 'speaker(?:s|es|ed|ing)?', 'jukebox(?:es)?', 'gramophone', 'phonograph',
].join('|');

/** 具体声源识别(词边界严格,不用 \w* 兜底) */
const CONCRETE_SOUND_PATTERN = new RegExp(
  `(?:^|[^a-z])(?:${CONCRETE_SOUND_WORDS})(?![a-z])`,
  'i',
);

/**
 * 否定式:只剔除「否定词后紧邻的那个声源词」,**不丢弃整句**。
 *
 * 为何不能按小句整体丢弃(2026-11-22 复审实证):official 后端一条真实产物的
 * soundscape 是单句「…the rustling of heavy cloth, **devoid of any background
 * music**.」——按句丢弃会把前半句的真实声源(whistling/rustling/footsteps)
 * 一起丢掉 → 误拒一条完全合格的产物。
 * 精确剔除(只去否定词后 0~3 个词内的声源)才既治「no footsteps, no wind,
 * no voices, only silence」又不误杀。
 *
 * ⚠️ 否定词**必须带词边界**(`\b`):否则 "Casi**no** ambience with **clinking** chips"
 * 里的 "no" 会被当成否定词,把后面的 clinking 一起剔掉 → 误拒一条合格产物
 * (2026-11-22 自查实测)。
 */
const NEGATED_SOUND_PATTERN = new RegExp(
  `\\b(?:no|without|not|devoid\\s+of|devoid\\s+from|free\\s+of|free\\s+from|absence\\s+of|lacking|lacks?|nor|nothing|none|neither|zero)\\b\\s+(?:\\w+\\s+){0,3}?(?:${CONCRETE_SOUND_WORDS})`,
  'gi',
);

/**
 * 环境音段是否「有实质内容」(2026-11-21 新增，2026-11-22 复审重整)。
 *
 * 业务约束:平台统一后期配轨,**禁止模型生成背景音乐**,但**环境音必须有**
 * (情绪与氛围一律由环境音效与对白承载)。所以 `overall_soundscape` 段
 * 必须是**具体的环境音/动作音描述**,而不是空段或「Room tone.」这类
 * 无信息量的占位——后者等于没有环境音。
 *
 * 放行口径:段内有具体声源(风声/雨声/脚步声/器物碰撞/呼吸…),即使
 * 句子同时提到 "room tone" 也算有内容(实测 143/358 条含 room tone 且
 * 同时写满了具体声源,不能误杀)。
 */
function soundscapeHasContent(soundscape: string): boolean {
  const t = (soundscape || '').trim();
  if (!t) return false;
  if (/^n\/?a$/i.test(t)) return false;
  // 先剔除否定式里的声源词(只去被否定的那个),再找剩余的具体声源
  const stripped = t.replace(NEGATED_SOUND_PATTERN, ' ');
  return CONCRETE_SOUND_PATTERN.test(stripped);
}

interface SubjectAlias {
  alias: string;
  normalized: string;
  subject: number;
}

interface SubjectIndex {
  aliases: SubjectAlias[];
  environments: Set<number>;
  skipReasons: string[];
  /**
   * 宽口径别名(2026-11-04):主体行以大写专有名开头时登记英文名(如 `He Yiguan, the male
   * character in <Picture 1>`)。真实产物普遍不写 `English (中文名)` 括号形态,导致
   * aliases 为空 → 主体/说话人两套检查全程空转(日志里的 subjectBad=0 属假绿)。
   * 宽口径别名**只用于报数与日志**,不参与拒收(见 buildSubjectIndex 的调用方)。
   */
  wideAliases: SubjectAlias[];
  /** 宽口径别名歧义跳过原因 */
  wideSkipReasons: string[];
}

interface SemanticAnalysis {
  subjectIssues: string[];
  speakerIssues: string[];
  semanticIssues: string[];
  /** 角色→参考图绑定错误(direct 专属,拒收) */
  bindingIssues: string[];
  /** 牌面事实漂移(direct 专属,拒收) */
  cardIssues: string[];
  /** 宽口径可解析角色数(仅报数) */
  aliasSubjectCount: number;
  /** 宽口径别名歧义跳过数(仅报数) */
  aliasSkipCount: number;
  /** detailed_description 缺 <Subject N> 绑定的具名引用数(仅报数) */
  subjectTagMissingCount: number;
  skipReasons: string[];
}

const escapeQualityRegExp = (value: string): string =>
  value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const normalizeSubjectAlias = (value: string): string =>
  value.trim().toLocaleLowerCase().replace(/\s+/g, ' ');
const maskDialogue = (value: string): string =>
  value.replace(/<d>[\s\S]*?<\/d>/g, (tag) => ' '.repeat(tag.length));

/** 只接受定义中明确写出的中英双语文名,不猜拼音或靠图片顺序推断身份 */
function buildSubjectIndex(text: string): SubjectIndex {
  const definitions = section(text, 'subject_definitions', 'summary');
  const environments = new Set<number>();
  const candidates = new Map<string, SubjectAlias[]>();
  const wideCandidates = new Map<string, SubjectAlias[]>();
  for (const match of definitions.matchAll(/<Subject\s+(\d+)>\s+is\s+([^\n]+)/gi)) {
    const subject = Number(match[1]);
    const body = match[2];
    if (/\benvironment\b/i.test(body)) environments.add(subject);
    const named = body.match(
      /^(?:the\s+)?(?:character\s+)?([A-Za-z][A-Za-z .'-]{0,50}?)\s*\(([\p{Script=Han}·]{2,12})\)/u,
    );
    if (named) {
      for (const alias of [named[1].trim(), named[2].trim()]) {
        const item = { alias, normalized: normalizeSubjectAlias(alias), subject };
        candidates.set(item.normalized, [...(candidates.get(item.normalized) || []), item]);
      }
    }
    // 宽口径:主体行开头的专有名(He Yiguan / Lin Yichen …)也算一个别名候选。
    // 只登记「以大写字母开头的连续专有名词组」,避免把 "the male character…" 这类
    // 描述性开头误当角色名;环境行不登记。
    // 注意:不能因上面没匹配到双语括号形态就跳过——真实产物普遍不写括号中文名。
    if (!/\benvironment\b/i.test(body)) {
      const wide = body.match(/^([A-Z][A-Za-z'’-]*(?:\s+[A-Z][A-Za-z'’-]*){0,3})\b/);
      if (wide && wide[1].trim().length >= 2) {
        const alias = wide[1].trim();
        const item = { alias, normalized: normalizeSubjectAlias(alias), subject };
        wideCandidates.set(item.normalized, [
          ...(wideCandidates.get(item.normalized) || []),
          item,
        ]);
      }
    }
  }
  const aliases: SubjectAlias[] = [];
  const skipReasons: string[] = [];
  for (const [normalized, items] of candidates) {
    const subjects = new Set(items.map((item) => item.subject));
    if (subjects.size !== 1) {
      skipReasons.push(`角色别名 ${items[0].alias} 对应多个 Subject,跳过该别名绑定检查`);
      continue;
    }
    aliases.push(items[0]);
  }
  aliases.sort((a, b) => b.alias.length - a.alias.length);
  // 宽口径别名:歧义即跳过(绝不猜),仅用于报数
  const wideAliases: SubjectAlias[] = [];
  const wideSkipReasons: string[] = [];
  for (const [normalized, items] of wideCandidates) {
    const subjects = new Set(items.map((item) => item.subject));
    if (subjects.size !== 1) {
      wideSkipReasons.push(
        `宽口径角色名 ${items[0].alias} 对应多个 Subject,跳过该名统计`,
      );
      continue;
    }
    wideAliases.push(items[0]);
  }
  wideAliases.sort((a, b) => b.alias.length - a.alias.length);
  return {
    aliases,
    environments,
    skipReasons,
    wideAliases,
    wideSkipReasons,
  };
}

function aliasPattern(alias: string, suffix = ''): RegExp {
  const escaped = escapeQualityRegExp(alias);
  // 英文名加单词边界,中文名按原文精确匹配;不猜测其他别名
  const body = /[A-Za-z]/.test(alias)
    ? `(?<![A-Za-z])${escaped}(?![A-Za-z])`
    : escaped;
  return new RegExp(`${body}${suffix}`, 'giu');
}

function validateDetailedSubjectReferences(
  text: string,
  index: SubjectIndex,
): string[] {
  const detailed = maskDialogue(section(text, 'detailed_description', 'overall_soundscape'));
  const issues: string[] = [];
  const seenAliases = new Set<string>();
  for (const item of index.aliases) {
    for (const match of detailed.matchAll(aliasPattern(item.alias))) {
      // 每名角色只校验首次具名引用,避免把后续反应/旁听者的自然裸名提及全部判错
      if (seenAliases.has(item.normalized)) continue;
      seenAliases.add(item.normalized);
      const before = detailed.slice(Math.max(0, match.index! - 100), match.index!);
      // <Subject 2>, He Yiguan (荷一官) 中的中文括号名与英文名是同一引用,不重复要求标签
      const bilingualContinuation = index.aliases.some(
        (other) =>
          other.subject === item.subject &&
          other.alias !== item.alias &&
          (before.endsWith(`${other.alias} (`) || before.endsWith(`${other.alias}(`)),
      );
      if (bilingualContinuation) continue;
      const binding = before.match(/<Subject\s+(\d+)>(?:\s*\(S\d+\))?\s*,\s*$/i);
      if (!binding || Number(binding[1]) !== item.subject) {
        issues.push(
          `${item.alias} 缺少正确的视觉 <Subject ${item.subject}> 紧邻绑定` +
            (binding ? `(实际为 Subject ${binding[1]})` : ''),
        );
      }
    }
  }
  return issues;
}

interface VocalCandidate {
  position: number;
  key: string;
  voiceId: number;
}

/** 从输出自身还原说话主体;输入 speaker 为空时仍能检查实际发声顺序 */
function resolveVisibleVocalBinding(
  text: string,
  match: MatchedDialogue,
  index: SubjectIndex,
): { key: string; voiceId: number } | undefined {
  const shotStart = Math.max(0, text.lastIndexOf('[Shot ', match.start));
  const before = maskDialogue(text.slice(shotStart, match.start));
  const candidates: VocalCandidate[] = [];
  for (const subject of before.matchAll(/<Subject\s+(\d+)>(?:\s*\(S(\d+)\))?/gi)) {
    candidates.push({
      position: subject.index!,
      key: `subject:${Number(subject[1])}`,
      voiceId: Number(subject[2] || 0),
    });
  }
  for (const item of index.aliases) {
    for (const alias of before.matchAll(aliasPattern(item.alias, '(?:\\s*\\(S(\\d+)\\))?'))) {
      candidates.push({
        position: alias.index!,
        key: `subject:${item.subject}`,
        voiceId: Number(alias[1] || 0),
      });
    }
  }
  candidates.sort((a, b) => a.position - b.position);
  const current = candidates[candidates.length - 1];
  if (!current) return undefined;
  if (current.voiceId) return { key: current.key, voiceId: current.voiceId };
  const previous = [...candidates]
    .reverse()
    .find((candidate) => candidate.key === current.key && candidate.voiceId > 0);
  return { key: current.key, voiceId: previous?.voiceId || 0 };
}

function validateVisibleSpeakers(
  text: string,
  matched: MatchedDialogue[],
  index: SubjectIndex,
): { issues: string[]; skipReasons: string[] } {
  const visible = matched.filter((match) => !match.input.voiceover);
  const resolved = visible.map((match) => resolveVisibleVocalBinding(text, match, index));
  if (resolved.some((binding) => !binding)) {
    return {
      issues: [],
      skipReasons: ['部分可见台词缺少可解析的输出说话主体,跳过整组 speaker 顺序校验'],
    };
  }
  const issues: string[] = [];
  const expectedBySubject = new Map<string, number>();
  const subjectByVoice = new Map<number, string>();
  resolved.forEach((binding, i) => {
    const current = binding!;
    const subject = Number(current.key.split(':')[1]);
    if (index.environments.has(subject)) {
      issues.push(`环境 <Subject ${subject}> 被绑定为普通台词说话人`);
    }
    let expected = expectedBySubject.get(current.key);
    if (!expected) {
      expected = expectedBySubject.size + 1;
      expectedBySubject.set(current.key, expected);
    }
    if (!current.voiceId) {
      issues.push(`第 ${i + 1} 句可见台词的 <Subject ${subject}> 缺少 (S${expected})`);
      return;
    }
    if (current.voiceId !== expected) {
      issues.push(
        `第 ${i + 1} 句可见台词 <Subject ${subject}> 应复用/使用 (S${expected}),实际为 (S${current.voiceId})`,
      );
    }
    const owner = subjectByVoice.get(current.voiceId);
    if (owner && owner !== current.key) {
      issues.push(`(S${current.voiceId}) 同时绑定 ${owner} 与 ${current.key}`);
    } else {
      subjectByVoice.set(current.voiceId, current.key);
    }
  });
  return { issues, skipReasons: [] };
}

function validateSourceVisualSemantics(sourcePrompt: string, text: string): string[] {
  const detailed = section(text, 'detailed_description', 'overall_soundscape');
  const opening = detailed.split(/\[Shot\s+1\]/i)[0];
  const issues: string[] = [];
  // 只认源文明确的肯定式高饱和要求;通用禁令中的“禁过于饱和”不会命中
  const sourceHighSaturation = /画面[^。\n]{0,16}高饱和|高饱和(?:画面|色调|色彩)/.test(sourcePrompt);
  if (
    sourceHighSaturation &&
    /desaturated|low[-\s]saturation|muted (?:color|colour|palette)/i.test(opening)
  ) {
    issues.push('源分镜明确要求高饱和,全局风格却写成 desaturated/low-saturation');
  }
  if (
    /desaturated|low[-\s]saturation/i.test(opening) &&
    /high[-\s]saturation|highly saturated/i.test(opening)
  ) {
    issues.push('全局色彩描述同时包含低饱和与高饱和');
  }

  const sourceShots = new Map<number, string>();
  for (const match of sourcePrompt.matchAll(/【分镜\s*(\d+)[^】]*】([\s\S]*?)(?=【分镜\s*\d+|$)/g)) {
    sourceShots.set(Number(match[1]), match[2]);
  }
  const outputShots = new Map<number, string>();
  for (const match of detailed.matchAll(/\[Shot\s+(\d+)\]([\s\S]*?)(?=\[Shot\s+\d+\]|$)/gi)) {
    outputShots.set(Number(match[1]), match[2]);
  }
  for (const [shot, source] of sourceShots) {
    if (!/点数未露|点数未见|将见点数未见|牌面(?:内容)?(?:悬而)?未露|牌面将露未露|牌面不出现可辨认文字数字/.test(source)) {
      continue;
    }
    const output = maskDialogue(outputShots.get(shot) || '');
    if (!output) continue;
    // 2026-11-04 扩词:原正则只认 reveal the numbers/ranks/values/points,
    // 漏掉实测错稿里的 "revealing their contents"(提前露出牌面)。
    // 补 contents/faces/cards 等表述;仍带否定语境护栏(without/before/stop…),
    // 且 "unrevealed" 不命中(词边界,un- 前缀不算)。
    const valueRevealPatterns = [
      /\breveal(?:ing|s|ed)?\s+(?:the\s+|their\s+|its\s+|his\s+|her\s+)?(?:card\s+)?(?:numbers?|ranks?|values?|points?|contents?|faces?|cards?)\b/gi,
      /\b(?:numbers?|ranks?|values?|points?)\s+(?:are|become|becomes)\s+(?:fully\s+)?(?:visible|readable|exposed)\b/gi,
      /\b(?:card\s+)?(?:contents?|faces?)\s+(?:are|become|becomes|is)\s+(?:fully\s+)?(?:visible|readable|exposed)\b/gi,
    ];
    const revealsValues = valueRevealPatterns.some((pattern) =>
      [...output.matchAll(pattern)].some((match) => {
        // without/before/stop 等否定或拦截语境不算“牌面已经可见”
        const before = output.slice(Math.max(0, match.index! - 40), match.index!);
        return !/(?:without|before|stop(?:ping)?|avoid(?:ing)?|until|not)\s+$/i.test(before);
      }),
    );
    if (revealsValues) issues.push(`[Shot ${shot}] 源分镜要求牌面未露,输出却明确写出点数/牌面可见`);
  }
  return issues;
}

/**
 * 角色 → 参考图绑定一致性校验(2026-11-04,direct 参考图错位根治项,拦人的主闸门)。
 *
 * 病理(实测 2026-11-04 赌场片段):direct 产物里每个角色只剩一张图(服装图),
 * 面部图整个从 subject_definitions 消失 → H3 只锁装束照,出片人物不锁脸。
 *
 * 判定**不依赖角色名**(模型写英文名还是中文名都能查),只看「源里的图集合」与
 * 「产物里每条 Subject 定义引用的图集合」是否对齐:
 * - 源角色的某张图在产物里一张 Subject 都没引用 → 该图丢失;
 * - 源角色的图散落在 ≥2 条 Subject 定义里 → 一个角色被拆成多个 Subject;
 * - 一条 Subject 定义同时引用两个不同源角色的图 → 角色被混写。
 *
 * 免检口径(防误杀):不属于任何角色的图(场景/道具)不做归属要求;源解析不出角色行
 * 则整组跳过;源角色只有 1 张图时只查「是否出现」不查「是否同条」。
 */
interface SubjectPictureUsage {
  /** Subject 编号 */
  subject: number;
  /** 该 Subject 定义行引用的图片编号集合 */
  pictures: Set<number>;
}

function parseSubjectPictureUsage(text: string): SubjectPictureUsage[] {
  const definitions = section(text, 'subject_definitions', 'summary');
  const usages: SubjectPictureUsage[] = [];
  for (const match of definitions.matchAll(/<Subject\s+(\d+)>\s+is\s+([^\n]+)/gi)) {
    const pictures = new Set(
      [...match[2].matchAll(/<Picture (\d+)>/g)].map((m) => Number(m[1])),
    );
    usages.push({ subject: Number(match[1]), pictures });
  }
  return usages;
}

function validateSourcePictureBindings(
  sourcePrompt: string,
  text: string,
): { issues: string[]; skipReasons: string[] } {
  const issues: string[] = [];
  const skipReasons: string[] = [];
  const roles = extractOpenH3CharacterPictureRoles(sourcePrompt, 1e9);
  if (!roles.length) {
    skipReasons.push('源提示词未解析出角色参考图绑定,跳过参考图绑定一致性检查');
    return { issues, skipReasons };
  }
  const usages = parseSubjectPictureUsage(text);
  if (!usages.length) {
    skipReasons.push('产物缺少 subject_definitions 段,跳过参考图绑定一致性检查');
    return { issues, skipReasons };
  }
  // 图 → 归属角色(一张图只属一个角色;重复归属由「混入」规则捕获)
  const ownerOf = new Map<number, string>();
  for (const role of roles) {
    for (const n of role.pictures) {
      if (!ownerOf.has(n)) ownerOf.set(n, role.name);
    }
  }
  for (const role of roles) {
    const expected = role.pictures;
    const owners = usages.filter((u) =>
      expected.some((n) => u.pictures.has(n)),
    );
    if (!owners.length) {
      issues.push(
        `角色 ${role.name} 的参考图 ${expected
          .map((n) => `<Picture ${n}>`)
          .join('、')} 未出现在 subject_definitions 的任何 Subject 中`,
      );
      continue;
    }
    // 源角色只有一张图时,只要求「出现过」,不要求「同条」(模型可能合法地拆行描述)
    if (expected.length > 1) {
      const merged = owners.some((u) => expected.every((n) => u.pictures.has(n)));
      if (!merged) {
        issues.push(
          `角色 ${role.name} 的参考图被拆到不同 Subject(源为 ${expected
            .map((n) => `<Picture ${n}>`)
            .join('、')},产物为 ${owners
            .map((u) => `<Subject ${u.subject}>(${[...u.pictures]
              .filter((n) => expected.includes(n))
              .map((n) => `<Picture ${n}>`)
              .join('、')})`)
            .join('/')})`,
        );
      }
    }
    // 一条 Subject 定义混入了别的角色的图
    for (const usage of owners) {
      const foreign = [...usage.pictures].filter((n) => {
        const owner = ownerOf.get(n);
        return owner !== undefined && owner !== role.name;
      });
      if (foreign.length) {
        issues.push(
          `<Subject ${usage.subject}> 混入了其他角色的参考图 ${foreign
            .map((n) => `<Picture ${n}>`)
            .join('、')}`,
        );
      }
    }
  }
  return { issues, skipReasons };
}

/**
 * 牌面点数/花色漂移校验(2026-11-04):源写「红桃K」,产物写成 "a red queen of hearts"
 * → 画面与源事实矛盾,出片是错牌。
 *
 * 只在源文**唯一**出现一张牌时启用(源有多张牌时无法确定哪张被描述,跳过并记原因);
 * 台词先掩码(锁定台词是源事实本身,不能自比)。
 */
const OPENH3_CARD_SUIT_MAP: Array<[RegExp, string]> = [
  [/红桃/, 'hearts'],
  [/黑桃/, 'spades'],
  [/方块/, 'diamonds'],
  [/梅花/, 'clubs'],
];
const OPENH3_CARD_RANK_MAP: Array<[RegExp, string]> = [
  [/\bK\b|王|Ace|ace/, 'king'],
  [/\bQ\b|queen/i, 'queen'],
  [/\bJ\b|jack/i, 'jack'],
  [/\bA\b|ace/i, 'ace'],
];

function validateSourceCardFacts(
  sourcePrompt: string,
  text: string,
): { issues: string[]; skipReasons: string[] } {
  const issues: string[] = [];
  const skipReasons: string[] = [];
  const cards: Array<{ suit: string; rank: string; raw: string }> = [];
  for (const [suitRe, suit] of OPENH3_CARD_SUIT_MAP) {
    for (const [rankRe, rank] of OPENH3_CARD_RANK_MAP) {
      const re = new RegExp(
        `${suitRe.source}[^。;；\\n]{0,8}?${rankRe.source}`,
        'g',
      );
      for (const m of sourcePrompt.matchAll(re)) {
        cards.push({ suit, rank, raw: m[0].trim() });
      }
    }
  }
  if (!cards.length) return { issues, skipReasons };
  if (cards.length > 1) {
    skipReasons.push(
      `源提示词出现 ${cards.length} 处牌面描述,无法确定被改写的是哪一张,跳过牌面事实检查`,
    );
    return { issues, skipReasons };
  }
  const source = cards[0];
  const body = maskDialogue(text);
  // 产物里的牌面表述:king/queen/jack/ace of hearts/spades/diamonds/clubs,
  // 允许前置修饰(red/black/lucky …)
  const cardRe =
    /\b(?:(red|black|lucky|sunken|ace|king|queen|jack)\s+)?(king|queen|jack|ace)\s+of\s+(hearts|spades|diamonds|clubs)\b/gi;
  for (const m of body.matchAll(cardRe)) {
    const rank = m[2].toLowerCase();
    const suit = m[3].toLowerCase();
    if (rank === source.rank && suit === source.suit) continue;
    // 同花色不同点数,或同点数不同花色 → 漂移
    if (suit === source.suit || rank === source.rank) {
      issues.push(
        `牌面事实漂移:源提示词为「${source.raw}」(${source.suit} ${source.rank}),` +
          `产物写成「${m[0].trim()}」(${suit} ${rank})`,
      );
    }
  }
  return { issues, skipReasons };
}

/**
 * 统计 detailed_description 里「写了角色名却没紧邻 <Subject N> 绑定」的具名引用数
 * (2026-11-04,仅报数不拒收)。用宽口径别名,让「正文整段没写 <Subject N>」这类
 * 原本静默空转的问题在日志里可见(真实产物普遍只写英文名,窄口径别名表为空)。
 */
function countMissingSubjectTags(text: string, index: SubjectIndex): number {
  if (!index.wideAliases.length) return 0;
  const detailed = maskDialogue(section(text, 'detailed_description', 'overall_soundscape'));
  let missing = 0;
  const seen = new Set<string>();
  for (const item of index.wideAliases) {
    for (const match of detailed.matchAll(aliasPattern(item.alias))) {
      if (seen.has(item.normalized)) continue;
      seen.add(item.normalized);
      const before = detailed.slice(Math.max(0, match.index! - 100), match.index!);
      const binding = before.match(/<Subject\s+(\d+)>(?:\s*\(S\d+\))?\s*,\s*$/i);
      if (!binding || Number(binding[1]) !== item.subject) missing++;
    }
  }
  return missing;
}

function analyzeDirectSemantics(
  sourcePrompt: string,
  text: string,
  matched: MatchedDialogue[],
): SemanticAnalysis {
  const index = buildSubjectIndex(text);
  const speakers = validateVisibleSpeakers(text, matched, index);
  const bindings = validateSourcePictureBindings(sourcePrompt, text);
  const cardFacts = validateSourceCardFacts(sourcePrompt, text);
  return {
    subjectIssues: validateDetailedSubjectReferences(text, index),
    speakerIssues: speakers.issues,
    semanticIssues: validateSourceVisualSemantics(sourcePrompt, text),
    bindingIssues: bindings.issues,
    cardIssues: cardFacts.issues,
    aliasSubjectCount: index.wideAliases.length,
    aliasSkipCount: index.wideSkipReasons.length,
    subjectTagMissingCount: countMissingSubjectTags(text, index),
    skipReasons: [
      ...index.skipReasons,
      ...speakers.skipReasons,
      ...bindings.skipReasons,
      ...cardFacts.skipReasons,
    ],
  };
}

/** skill/direct 共用检查;所有指标先于任何校验提前返回计算 */
export function inspectH3OutputQuality(
  opts: H3OutputQualityOptions,
): OpenH3DirectInspection {
  const { mode, text, dialogue, pictureCount } = opts;
  const required = new Map<string, OpenH3DialogueLine[]>();
  for (const d of dialogue) {
    const language = normalizeOpenH3DialogueLanguage(d.language);
    if (!language) continue;
    const key = dialogueKey(language, d.text);
    required.set(key, [...(required.get(key) || []), d]);
  }

  const matched: MatchedDialogue[] = [];
  let duplicateCount = 0;
  let unlockedCount = 0;
  let groundedCount = 0;
  const groundedSpeech = opts.groundedSpeech;
  const groundedState: GroundedMatchState = { usedClauses: new Set(), usedRegions: new Set() };
  const outputTagRe = /<d>\s*\[([^\]]+)\]\s*([\s\S]*?)<\/d>/g;
  for (const match of text.matchAll(outputTagRe)) {
    const language = normalizeOpenH3DialogueLanguage(match[1]);
    if (!language) continue;
    const rawText = (match[2] || '').trim();
    const rawKey = dialogueKey(language, rawText);
    const unquotedKey = dialogueKey(language, stripPairedDialogueQuotes(rawText));
    let key = required.has(rawKey) ? rawKey : unquotedKey;
    let queue = required.get(key);
    if (!queue) {
      // 说话人前缀兼容:模型偶尔把「罗大鹏:」写进 <d> 内(H3 规范要求说话人 ID 在 <d> 外),
      // 同一形态在 grounded 路径已兼容,这里补上 locked 路径,否则同一句台词会因为
      // 「带前缀 / 不带前缀」两种写法得到相反结论(2026-11-14 复核发现)。
      const split = splitGroundedSpeakerPrefix(rawText);
      if (
        split &&
        split.prefix.length >= 2 &&
        groundedSpeech?.source &&
        groundedSpeech.source.includes(split.prefix)
      ) {
        const strippedKey = dialogueKey(language, split.rest);
        const strippedQueue = required.get(strippedKey);
        if (strippedQueue) {
          key = strippedKey;
          queue = strippedQueue;
        }
      }
    }
    if (!queue) {
      // 锁定清单之外的 <d>:能溯源到源提示词口播(剧本分解把台词写成散文等)的放行,
      // 溯不到源的仍是模型自造语音,必须拒收(见 matchGroundedSpeech)
      const groundedMatch = matchGroundedSpeech(rawText, groundedSpeech, groundedState);
      if (groundedMatch) {
        // 源文把这段标成画外音时,模型必须按画外音写:
        // 否则可见角色替画外音开口 → 口型代说(grounded 路径原本完全不查这一条)。
        if (groundedMatch.voiceover && !hasOffscreenMarkerBefore(text, match.index!)) {
          unlockedCount++;
          continue;
        }
        groundedCount++;
        continue;
      }
      unlockedCount++;
      continue;
    }
    const input = queue.shift();
    if (!input) {
      // 已知 key 超出输入次数是 duplicate,不再重复计入 unlocked
      duplicateCount++;
      continue;
    }
    // 锁定台词也认领源文区域:否则同一条源文台词能先被 locked 命中、
    // 再被 grounded 放行一次 ⇒ 同一句在片里念两遍而门不报重复
    consumeGroundedRegion(groundedState, groundedSpeech, rawText);
    matched.push({ input, start: match.index!, end: match.index! + match[0].length });
  }

  const lockedCount = dialogue.filter((d) => normalizeOpenH3DialogueLanguage(d.language)).length;
  const missingCount = lockedCount - matched.length;
  const residual = text.replace(outputTagRe, '');
  const malformedDialogueTagCount = (residual.match(/<\/?d\b/g) || []).length;
  const bareLanguageTagCount = [...residual.matchAll(/\[([^\]\n]+)\]/g)].filter(
    (m) => normalizeOpenH3DialogueLanguage(m[1]),
  ).length;
  const voiceoverCount = dialogue.filter((d) => d.voiceover).length;
  const voiceoverIssues = matched.flatMap((match) =>
    match.input.voiceover ? validateVoiceoverMatch(text, match) : [],
  );
  const musicConflict = musicContradiction(
    section(text, 'overall_soundscape', 'non_diegetic_music'),
    // 只取首段:该段之后常跟模型追加的尾声废话,不截断则 N/A 判定失效(见 sectionFirstParagraph)
    sectionFirstParagraph(text, 'non_diegetic_music'),
  );
  const semantics = opts.sourcePrompt
    ? analyzeDirectSemantics(opts.sourcePrompt, text, matched)
    : undefined;
  const metrics: OpenH3DirectDialogueMetrics = {
    lockedCount,
    verbatimCount: matched.length,
    missingCount,
    duplicateCount,
    markerLeakCount: [...text.matchAll(/\[DIALOGUE-(?:\d+|N)\]/g)].length,
    unlockedCount,
    groundedCount,
    malformedDialogueTagCount,
    bareLanguageTagCount,
    voiceoverCount,
    voiceoverInvalidCount: voiceoverIssues.length,
    musicContradictionCount: musicConflict ? 1 : 0,
    subjectInvalidCount: semantics?.subjectIssues.length || 0,
    speakerInvalidCount: semantics?.speakerIssues.length || 0,
    semanticInvalidCount: semantics?.semanticIssues.length || 0,
    semanticSkipCount: semantics?.skipReasons.length || 0,
    pictureBindingInvalidCount: semantics?.bindingIssues.length || 0,
    cardFactInvalidCount: semantics?.cardIssues.length || 0,
    aliasSubjectCount: semantics?.aliasSubjectCount || 0,
    subjectTagMissingCount: semantics?.subjectTagMissingCount || 0,
    aliasSkipCount: semantics?.aliasSkipCount || 0,
  };

  let invalid = validateH3SkillOutput(mode, text);
  if (!invalid && /<Video\s*\d/.test(text)) invalid = '输出含 <Video N> 幻觉引用(未附视频)';
  if (!invalid && missingCount > 0) {
    const matchedInputs = new Set(matched.map((m) => m.input));
    const missing = dialogue.find((d) => !matchedInputs.has(d));
    invalid = `锁定台词未逐字出现在 <d> 中: ${(missing?.text || dialogue[0]?.text || '').slice(0, 20)}`;
  }
  if (!invalid && duplicateCount > 0) invalid = '锁定台词在 <d> 中重复出现(超出输入锁定次数)';
  if (!invalid && unlockedCount > 0) invalid = '输出含未锁定/续写台词 <d>(禁止新增语音)';
  if (!invalid && malformedDialogueTagCount > 0) invalid = '输出含残缺 <d> 标签';
  if (!invalid && bareLanguageTagCount > 0) invalid = '输出含裸语言标签(台词必须包在 <d> 中)';
  if (!invalid && metrics.markerLeakCount > 0) invalid = '输出含 [DIALOGUE-N] 台词清单编号泄漏';
  if (!invalid) {
    const refs = [...text.matchAll(/<Picture (\d+)>/g)].map((m) => Number(m[1]));
    const out = refs.find((n) => n < 1 || n > pictureCount);
    if (out !== undefined) invalid = `输出引用越界 <Picture ${out}>(附件共 ${pictureCount} 张)`;
  }
  if (!invalid && opts.audioCount !== undefined && opts.audioCount > 0) {
    const audioRefs = [...text.matchAll(/<Audio (\d+)>/g)].map((m) => Number(m[1]));
    const out = audioRefs.find((n) => n < 1 || n > opts.audioCount!);
    if (out !== undefined) invalid = `输出引用越界 <Audio ${out}>(附件共 ${opts.audioCount} 条)`;
  }
  if (!invalid && voiceoverIssues.length > 0) {
    invalid = `画外音结构不完整: ${voiceoverIssues[0]}`;
  }
  if (!invalid && musicConflict) invalid = 'overall_soundscape 与 non_diegetic_music 配乐语义冲突';
  if (!invalid && semantics && semantics.subjectIssues.length > 0) {
    invalid = `角色 Subject 绑定错误: ${semantics.subjectIssues[0]}`;
  }
  if (!invalid && semantics && semantics.speakerIssues.length > 0) {
    invalid = `说话人编号错误: ${semantics.speakerIssues[0]}`;
  }
  // 参考图绑定错误优先:绑定错位直接导致出片人物不对,比牌面/视觉冲突更致命
  if (!invalid && semantics && semantics.bindingIssues.length > 0) {
    invalid = `角色参考图绑定错误: ${semantics.bindingIssues[0]}`;
  }
  if (!invalid && semantics && semantics.cardIssues.length > 0) {
    invalid = `牌面事实漂移: ${semantics.cardIssues[0]}`;
  }
  if (!invalid && semantics && semantics.semanticIssues.length > 0) {
    invalid = `源视觉语义冲突: ${semantics.semanticIssues[0]}`;
  }
  // 环境音段必须落到实质内容(2026-11-21 新增,2026-11-22 复审重整):
  // 业务要求「禁 BGM 但环境音必须有」,缺段(REF2V 旧口径漏检)或写成「Room tone.」
  // 这类无信息占位都等于没有环境音。放在**最后一道门**:环境音缺失比台词错位/牌面
  // 漂移轻,不应遮蔽更致命的错误。
  if (!invalid) {
    const audio = normalizeAndCheckH3Audio(text);
    if (audio.invalid) invalid = audio.invalid;
  }
  return { invalid, metrics, skipReasons: semantics?.skipReasons || [] };
}
