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
}

export interface OpenH3DirectInspection {
  invalid: string | null;
  metrics: OpenH3DirectDialogueMetrics;
}

export interface H3OutputQualityOptions {
  mode: H3SkillMode;
  text: string;
  dialogue: OpenH3DialogueLine[];
  pictureCount: number;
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
  return { invalid, metrics };
}
