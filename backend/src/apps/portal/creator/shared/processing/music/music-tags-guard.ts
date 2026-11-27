/**
 * ACE-Step tags 体检与修复（客户端侧兜底）
 *
 * 官方文档《ACE-Step-1.5-XL-SFT-提示词规范.md》给出两条 A/B 实测结论：
 * 1. 分段标签（`Tone:` / `Delivery:` / `Production:` …）会让频谱质心 362→1037Hz、
 *    高频占比 0.1→4.5% —— **比不写还刺耳**；
 * 2. 末尾不追加「发音句」会让频谱活跃度 rough 从 0.186 掉到 0.118（差 37%）。
 *
 * 服务端有 `validate_prompt.py` 校验器，但那是服务器本机脚本；这里在提交前做同样的
 * 体检 + 自动修复，保证「不管提示词是谁写的、怎么写的，送进模型前都符合官方写法」。
 */

/** 分段标签（出现即刺耳） */
const SECTION_LABEL_PATTERN =
  /\b(tone|delivery|production|bed|lead|mix|timbre|style|mood|rhythm|instrument|voicing|texture)\s*:/gi;

/** 长音类词（会把音符拖长） */
const SUSTAIN_WORDS = [
  'sustained',
  'sustain',
  'long decay',
  'long release',
  'long reverb tail',
  'reverberant tail',
  'drone',
  'droning',
  'lingering',
  'legato',
  'pedal',
  'fade-out',
  'fade out',
  'one long note',
  'continuous',
  'throughout',
];

/**
 * 具象音效词（会被音频码规划实现成一层噪声）
 *
 * 官方样例的 tags 里**一个音效词都没有**；实测带 footstep/heartbeat/wind 的 tags
 * → 频谱质心 661→855Hz、高频占比 3.97%→6.03%（"杂音里很难听"）。
 */
const SFX_WORDS = [
  'footsteps',
  'footstep',
  'footfall',
  'heartbeat',
  'heartbeat-like',
  'rainfall',
  'wind-through-door',
  'wind through door',
  'door creak',
  'creaking',
  'bell strike',
  'bell strike',
  'crackling',
  'whispering',
  'footsteps-like',
];

/**
 * 不协和摩擦类词（LLM 会逐字落实成刺耳高频）
 * 官方实测：官方样例 `pentatonic with a shadowed bianzhi` → 质心 661Hz / 高频 3.97%；
 * 换成 `minor seconds` 类摩擦描述 → 质心 855Hz / 高频 6.03%（明显刺耳）。
 */
const DISSONANCE_WORDS = [
  'minor seconds',
  'dissonant',
  'clashing',
  'grinding',
  'friction',
  'rubbing',
  'unsettled semitones',
  'microtonal clash',
  'tritone',
  'semitone cluster',
  'atonal',
];

/** 刺耳音色词 */
const HARSH_WORDS = [
  'piercing',
  'shrill',
  'harsh',
  'distorted',
  'screaming',
  'scream',
  'metallic shriek',
  'buzzing',
  'noisy',
];

/** 结尾「发音与质感句」（官方推荐，最多 3 个质感词） */
const ARTICULATION_SUFFIX =
  'clean articulate attacks, short clear note releases, no harsh overtones';

export interface TagsAudit {
  /** 体检/修复后可用于投喂的 tags */
  tags: string;
  /** 发现的问题（用于日志与提示） */
  issues: string[];
  /** 是否做过修复 */
  fixed: boolean;
}

/**
 * 体检 + 修复 tags
 *
 * @param rawTags 原始 tags（可能来自用户手输或模型产出）
 */
export function auditAndFixTags(rawTags: string): TagsAudit {
  const issues: string[] = [];
  let tags = (rawTags || '').trim();

  if (!tags) {
    return {
      tags: ARTICULATION_SUFFIX,
      issues: ['tags 为空（只能出噪声），已用最小可用内容兜底'],
      fixed: true,
    };
  }

  // ① 分段标签：整段剥掉（实测刺耳）
  const labelMatch = tags.match(SECTION_LABEL_PATTERN);
  if (labelMatch) {
    tags = tags.replace(SECTION_LABEL_PATTERN, ' ');
    issues.push(`含分段标签(${labelMatch.map((x) => x.trim()).join(' ')})，已剥离（分段标签实测会让频谱质心飙到 1037Hz）`);
  }

  // ⛔ 先保护否定短语：官方推荐的发音句本身就含 "no harsh overtones"，
  //    若不保护，黑名单里的 harsh 会把推荐句一起删掉。
  const negMask: string[] = [];
  tags = tags.replace(/\bno [a-z ]{3,24}/gi, (m) => {
    negMask.push(m.trim());
    return `\u0000N${negMask.length - 1}\u0000`;
  });

  // ② 长音词：删除（实测把长尾从 0.51s 拖到 1.40s）
  const lower = tags.toLowerCase();
  for (const w of SUSTAIN_WORDS) {
    if (lower.includes(w)) {
      tags = tags.replace(new RegExp(`\\b${escapeRegExp(w)}\\b`, 'gi'), ' ');
      issues.push(`含长音词 "${w}"，已删除（长音词会把音符拖长）`);
    }
  }

  // ③ 具象音效词：删除（会被实现成噪声层）
  const lowerS = tags.toLowerCase();
  for (const w of SFX_WORDS) {
    if (lowerS.includes(w)) {
      tags = tags.replace(new RegExp(`\\b${escapeRegExp(w)}\\b`, 'gi'), ' ');
      issues.push(`含具象音效词 "${w}"，已删除（会被实现成噪声层；母题只写律动或情绪）`);
    }
  }

  // ③ 不协和摩擦词：删除（实测会让频谱质心/高频占比飙升 → 刺耳）
  const lowerD = tags.toLowerCase();
  for (const w of DISSONANCE_WORDS) {
    if (lowerD.includes(w)) {
      tags = tags.replace(new RegExp(`\\b${escapeRegExp(w)}\\b`, 'gi'), ' ');
      issues.push(`含不协和摩擦描述 "${w}"，已删除（会落实成刺耳高频，改用 shadowed bianzhi / modal）`);
    }
  }

  // ③ 刺耳音色词：删除
  const lower2 = tags.toLowerCase();
  for (const w of HARSH_WORDS) {
    if (lower2.includes(w)) {
      tags = tags.replace(new RegExp(`\\b${escapeRegExp(w)}\\b`, 'gi'), ' ');
      issues.push(`含刺耳音色词 "${w}"，已删除`);
    }
  }

  // ④ 数字参数（BPM/时长/调性）：删除（与独立节点参数打架）
  const numParamMatch = tags.match(
    /\b\d{1,3}\s*(bpm|hz|seconds?|sec|minutes?|min)\b|\b\d{1,3}\s*bpm\b/gi,
  );
  if (numParamMatch && numParamMatch.length > 0) {
    tags = tags.replace(new RegExp(numParamMatch.map(escapeRegExp).join('|'), 'gi'), ' ');
    issues.push('含时长/速度数字参数，已删除（这些是独立节点参数，写进 tags 会打架）');
  }
  const keyMatch = tags.match(/\b([a-g](?:#|b)?\s*(major|minor))\b/gi);
  if (keyMatch && keyMatch.length > 0) {
    tags = tags.replace(new RegExp(keyMatch.map(escapeRegExp).join('|'), 'gi'), ' ');
    issues.push('含具体调性名，已删除（调性是独立节点参数）');
  }

  // ⑤ 编曲层次词：删除（实测 rough 掉到 0.104）
  const arrangement = [
    'with bass and drums',
    'layered',
    'call and response',
    'answered by',
    'and drums',
    'full band',
    'bed:',
  ];
  const lower3 = tags.toLowerCase();
  for (const w of arrangement) {
    if (lower3.includes(w)) {
      tags = tags.replace(new RegExp(escapeRegExp(w), 'gi'), ' ');
      issues.push(`含编曲层次描述 "${w}"，已删除（显式写编曲会牺牲频谱活跃度并拖长）`);
    }
  }

  // ⑥ 结尾发音与质感句：缺失则追加（实测不加 rough 差 37%）
  const hasArticulation = /articulate attacks|note releases|harsh overtones|reverb tail/i.test(
    tags,
  );
  if (!hasArticulation) {
    tags = `${tags}, ${ARTICULATION_SUFFIX}`;
    issues.push('缺少结尾的发音与质感句，已自动追加（实测不加频谱活跃度差 37%）');
  }

  // 还原被保护的否定短语
  tags = tags.replace(/\u0000N(\d+)\u0000/g, (_, i) => negMask[Number(i)] || '');

  // ⑦ 否定词不在末尾 → 移到末尾（否定词在句中会被 LLM 忽略甚至反向生效）
  //    判据：否定短语之后**还有别的内容**才算"不在末尾"
  const negFirst = tags.search(/\bno [a-z ]{3,24}/i);
  if (negFirst >= 0) {
    const tail = tags.slice(negFirst).trim();
    const negPhrase = (negMask[0] || '').trim();
    const isNegAtEnd =
      tail.toLowerCase() === negPhrase.toLowerCase() || !tail.includes(' ');
    if (!isNegAtEnd) {
      const withoutNeg = tags
        .slice(0, negFirst)
        .replace(/,\s*$/, '')
        .replace(/\s{2,}/g, ' ')
        .trim();
      tags = `${withoutNeg}, ${tail}`;
      issues.push('否定词不在末尾，已挪到末尾（否定词放句中会被忽略甚至反向生效）');
    }
  }

  // 收尾：清理多余逗号/空白
  tags = tags
    .replace(/,\s*,/g, ',')
    .replace(/\s{2,}/g, ' ')
    .replace(/,\s*$/, '')
    .replace(/^\s*,\s*/, '')
    .trim();

  return { tags, issues, fixed: issues.length > 0 };
}

/** 转义正则特殊字符 */
function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
