/**
 * H3 skill/direct 共用输出质量门(厂商层)。
 * 台词按输入条目一对一消费,保留 voiceover/openEnded 元数据;普通可见台词不套用画外音规则。
 */
import {
  validateH3SkillOutput,
  type H3SkillMode,
} from './h3-skill/prompt-builder';
import {
  normalizeOpenH3DialogueLanguage,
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
  malformedDialogueTagCount: number;
  bareLanguageTagCount: number;
  voiceoverCount: number;
  voiceoverInvalidCount: number;
  musicContradictionCount: number;
  subjectInvalidCount: number;
  speakerInvalidCount: number;
  semanticInvalidCount: number;
  semanticSkipCount: number;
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
  /** direct 传入原始提示词以启用源语义校验;skill/旧调用缺省时行为不变 */
  sourcePrompt?: string;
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
const dialogueKey = (language: string, text: string): string =>
  JSON.stringify([language, normalizeDialoguePunctuation(text)]);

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

function section(text: string, name: string, nextName?: string): string {
  // 同时兼容「name:\n内容」与「name: 同行内容」两种形态
  const startMatch = text.match(new RegExp(`^${name}:\\s*`, 'm'));
  if (!startMatch || startMatch.index === undefined) return '';
  const start = startMatch.index + startMatch[0].length;
  if (!nextName) return text.slice(start).trim();
  const rest = text.slice(start);
  const endMatch = rest.match(new RegExp(`^${nextName}:`, 'm'));
  return (endMatch && endMatch.index !== undefined ? rest.slice(0, endMatch.index) : rest).trim();
}

function sourcePattern(source: OpenH3VoiceSource): RegExp {
  switch (source) {
    case 'outside_door':
      return /(?:out|beyond|on) the other side of|(?:from |through )?(?:outside |beyond )?(?:the )?(?:closed |locked )?door|doorway|threshold/i;
    case 'phone':
      return /phone|receiver|handset|earpiece/i;
    case 'loudspeaker':
      return /loudspeaker|amplified|speaker system|broadcast|PA system|\bPA\b|intercom/i;
    case 'narration':
      return /non-diegetic|narration|narrator|inner (?:voice|monologue|thought)|internal monologue|voice.?over/i;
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
  const offscreen = before.match(/\b(?:says|announces|intones|declares)\b[^.]{0,180}\bin an off-screen voiceover\b/i);
  if (!offscreen) issues.push('缺少 says/announces in an off-screen voiceover 固定句式');

  const maxSubject = Math.max(
    0,
    ...[...text.matchAll(/<Subject\s+(\d+)>/g)].map((m) => Number(m[1])),
  );
  const ids = [...before.matchAll(/\(S(\d+)\)/g)];
  const voiceId = ids.length ? Number(ids[ids.length - 1][1]) : 0;
  if (!voiceId) issues.push('画外音缺少独立 (Sx)');
  else if (voiceId <= maxSubject) issues.push(`画外音 (S${voiceId}) 未大于可见 Subject 最大编号 ${maxSubject}`);

  const speakerClause = before.slice(Math.max(0, before.length - 240));
  if (/<Subject\s+\d+>/i.test(speakerClause) && offscreen) {
    const beforeOffscreen = speakerClause.slice(0, Math.max(0, speakerClause.length - offscreen[0].length));
    if (/<Subject\s+\d+>/i.test(beforeOffscreen)) {
      issues.push('画外音说话子句绑定了可见 <Subject N>');
    }
  }

  const afterWindow = text.slice(match.end).trimStart().slice(0, 300);
  const hasAllVisible =
    /all (?:visible|on-screen) characters|every (?:visible|on-screen) character|no visible character/i.test(afterWindow);
  const hasClosedLips = /closed|still/i.test(afterWindow) && /lips/i.test(afterWindow);
  if (!(hasAllVisible && hasClosedLips)) {
    issues.push('</d> 后紧邻文本缺少全员闭嘴声明');
  }

  const sourceRe = sourcePattern(voiceover.source);
  if (!sourceRe.test(shot)) issues.push(`当前 Shot 缺少实际声源(${voiceover.source})`);
  const soundscape = section(text, 'overall_soundscape', 'non_diegetic_music');
  if (!sourceRe.test(soundscape) || !/voice|speech|narration|announcer|caller/i.test(soundscape)) {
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

interface SubjectAlias {
  alias: string;
  normalized: string;
  subject: number;
}

interface SubjectIndex {
  aliases: SubjectAlias[];
  environments: Set<number>;
  skipReasons: string[];
}

interface SemanticAnalysis {
  subjectIssues: string[];
  speakerIssues: string[];
  semanticIssues: string[];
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
  for (const match of definitions.matchAll(/<Subject\s+(\d+)>\s+is\s+([^\n]+)/gi)) {
    const subject = Number(match[1]);
    const body = match[2];
    if (/\benvironment\b/i.test(body)) environments.add(subject);
    const named = body.match(
      /^(?:the\s+)?(?:character\s+)?([A-Za-z][A-Za-z .'-]{0,50}?)\s*\(([\p{Script=Han}·]{2,12})\)/u,
    );
    if (!named) continue;
    for (const alias of [named[1].trim(), named[2].trim()]) {
      const item = { alias, normalized: normalizeSubjectAlias(alias), subject };
      candidates.set(item.normalized, [...(candidates.get(item.normalized) || []), item]);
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
  return { aliases, environments, skipReasons };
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
    const valueRevealPatterns = [
      /\breveal(?:ing|s)?\s+(?:the\s+)?(?:card\s+)?(?:numbers?|ranks?|values?|points?)\b/gi,
      /\b(?:numbers?|ranks?|values?|points?)\s+(?:are|become|becomes)\s+(?:fully\s+)?(?:visible|readable|exposed)\b/gi,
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

function analyzeDirectSemantics(
  sourcePrompt: string,
  text: string,
  matched: MatchedDialogue[],
): SemanticAnalysis {
  const index = buildSubjectIndex(text);
  const speakers = validateVisibleSpeakers(text, matched, index);
  return {
    subjectIssues: validateDetailedSubjectReferences(text, index),
    speakerIssues: speakers.issues,
    semanticIssues: validateSourceVisualSemantics(sourcePrompt, text),
    skipReasons: [...index.skipReasons, ...speakers.skipReasons],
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
  const outputTagRe = /<d>\s*\[([^\]]+)\]\s*([\s\S]*?)<\/d>/g;
  for (const match of text.matchAll(outputTagRe)) {
    const language = normalizeOpenH3DialogueLanguage(match[1]);
    if (!language) continue;
    const rawText = (match[2] || '').trim();
    const rawKey = dialogueKey(language, rawText);
    const unquotedKey = dialogueKey(language, stripPairedDialogueQuotes(rawText));
    const key = required.has(rawKey) ? rawKey : unquotedKey;
    const queue = required.get(key);
    if (!queue) {
      unlockedCount++;
      continue;
    }
    const input = queue.shift();
    if (!input) {
      // 已知 key 超出输入次数是 duplicate,不再重复计入 unlocked
      duplicateCount++;
      continue;
    }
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
    section(text, 'non_diegetic_music'),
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
    malformedDialogueTagCount,
    bareLanguageTagCount,
    voiceoverCount,
    voiceoverInvalidCount: voiceoverIssues.length,
    musicContradictionCount: musicConflict ? 1 : 0,
    subjectInvalidCount: semantics?.subjectIssues.length || 0,
    speakerInvalidCount: semantics?.speakerIssues.length || 0,
    semanticInvalidCount: semantics?.semanticIssues.length || 0,
    semanticSkipCount: semantics?.skipReasons.length || 0,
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
  if (!invalid && semantics && semantics.semanticIssues.length > 0) {
    invalid = `源视觉语义冲突: ${semantics.semanticIssues[0]}`;
  }
  return { invalid, metrics, skipReasons: semantics?.skipReasons || [] };
}
