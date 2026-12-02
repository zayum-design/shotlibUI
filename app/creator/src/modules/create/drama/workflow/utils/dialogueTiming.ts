/**
 * 对白时长体检（2026-11-15）
 *
 * 口径与后端提示词《导演核心协议》「对白容量口径」**同源**（改一处必须同步另一处）：
 *   - 正常语速 6 字/秒（抢话 8、断续/哽咽 4）——短剧/故事片的自然对白节奏
 *   - 单镜对白时长下限 = 台词正文字数 ÷ 语速 + 1 秒（停顿与听者反应）
 *   - 15 秒片段里单个对白镜最多约 40 字（单镜 8 秒上限）
 *
 * ⚠️ **本模块是「体检」，不是「改时长」**：
 * 2026-11-15 深度核查确认——分镜提示词里内嵌了单镜秒数（`【分镜N | Xs】`），
 * **真正约束台词时长的是提示词里的单镜秒数，不是请求里的总时长**。
 * 所以「把总时长顶大」既治不了念经（模型仍按单镜秒数念），
 * 又会让「提示词 / 请求时长 / 面板显示 / 积分预估 / DB 记录」五处口径分叉。
 * ⇒ 本模块只做**检出 + 说清楚**（哪一镜、多少字、需要几秒、当前几秒），
 *   修法交给人（拆节拍 / 精简对白）或交给上游提示词规则。
 *
 * 用法：
 *   const checks = checkShotDialogueTiming(shots, characterNames);
 *   if (checks.some(c => c.over)) console.warn(formatDialogueTimingWarning(checks));
 */

/** 正常对白语速（字/秒）——短剧/故事片的自然对白节奏（与后端提示词同源） */
export const DIALOGUE_CHARS_PER_SECOND = 6;
/** 停顿与听者反应的缓冲（秒） */
export const DIALOGUE_BUFFER_SECONDS = 1;

export interface ShotLike {
  duration?: number;
  dialogue?: string | null;
}

export interface ShotTimingCheck {
  /** 分镜序号（1 起） */
  index: number;
  /** 台词正文字数（含标点，不含说话人前缀） */
  chars: number;
  /** 分镜声明的时长（秒） */
  duration: number;
  /** 按语速折算需要的最短时长（秒） */
  requiredSeconds: number;
  /** 实际语速（字/秒） */
  charsPerSecond: number;
  /** 台词装不进这个分镜的时长 */
  over: boolean;
  /** dialogue 字段缺失或不是字符串 ⇒ 无法核算（不是"没有对白"） */
  unknown: boolean;
}

/**
 * 行首说话人前缀：1-12 字、不含标点/空白/冒号 + 全角或半角冒号。
 * 与 `workflow/utils/scriptDialogueUtils.ts` 的 DIALOGUE_SPEAKER_RE 同口径。
 */
const SPEAKER_PREFIX_RE = /^([^\s：:，,。！!？?；;"'"「」『』（）()]{1,12})[：:]\s*/;

/**
 * 剥掉一行台词里的说话人前缀。
 *
 * - **给了角色名白名单**（推荐，两个调用点都拿得到 `characters`）：按已知角色名切，
 *   复合对白（「李丝丝：有人？…我先坐这儿。贺楠楠：你坐前面去」）也能正确剥离；
 *   台词正文里的冒号（"下午三点的船票：买好了"）不会被误剥。
 * - **没有白名单**：只剥行首那一个前缀（保守——宁可多算字，不可少算字）。
 */
export function stripLineSpeaker(line: string, speakerNames?: string[]): string {
  let rest = (line || '').trim();
  if (!rest) return '';
  const names = (speakerNames || []).map((n) => (n || '').trim()).filter(Boolean);

  if (names.length > 0) {
    // 行内复合对白：剥掉所有「已知角色名：」前缀
    for (const name of names) {
      const needle = `${name}：`;
      let idx = rest.indexOf(needle);
      while (idx >= 0) {
        rest = (rest.slice(0, idx) + rest.slice(idx + needle.length)).trim();
        idx = rest.indexOf(needle);
      }
    }
    // 行首前缀（角色名可能带年龄后缀，这里按「互为前缀」判定）
    let m = rest.match(SPEAKER_PREFIX_RE);
    while (m) {
      const candidate = m[1].trim();
      const hit = names.some(
        (n) => n === candidate || n.startsWith(candidate) || candidate.startsWith(n),
      );
      if (!hit) break;
      rest = rest.slice(m[0].length).trim();
      m = rest.match(SPEAKER_PREFIX_RE);
    }
    return rest;
  }

  const m = rest.match(SPEAKER_PREFIX_RE);
  return m ? rest.slice(m[0].length).trim() : rest;
}

/**
 * 取分镜里的台词正文。
 *
 * ⚠️ **不再从 prompt 的 `{...}` 里兜底抽取**——分镜提示词里的花括号并不只用于对白
 * （氛围描述等也可能出现），凭空抽出来会算出不存在的台词。
 * `dialogue` 字段缺失时返回空串，由 `checkShotDialogueTiming` 标记为「无法核算」。
 */
export function extractShotDialogueText(
  shot: ShotLike | null | undefined,
  speakerNames?: string[],
): string {
  const raw = typeof shot?.dialogue === 'string' ? shot.dialogue : '';
  if (!raw.trim()) return '';
  return raw
    .split('\n')
    .map((line) => stripLineSpeaker(line, speakerNames))
    .filter(Boolean)
    .join('');
}

/** 台词正文字数（含标点，不含说话人前缀、不含空白） */
export function countDialogueChars(dialogue: string): number {
  if (typeof dialogue !== 'string') return 0;
  return dialogue.replace(/\s+/g, '').length;
}

/** 按语速折算：说这些字最少需要几秒（含 1 秒停顿缓冲） */
export function requiredDialogueSeconds(
  chars: number,
  charsPerSecond = DIALOGUE_CHARS_PER_SECOND,
): number {
  if (!chars || chars <= 0) return 0;
  return chars / charsPerSecond + DIALOGUE_BUFFER_SECONDS;
}

/**
 * 单个 15 秒片段（episode）的对白上限（字）——**付费短剧 / 基座默认**。
 *
 * 与后端提示词《导演核心协议》「单个片段的对白上限」同源（改一处必须同步另一处）：
 *   2 个对白镜（各 5-7 秒）× 6 字/秒 ⇒ 每镜可装 24-36 字 ⇒ **一个片段 ≤ 60 字**。
 * 权威出处：`backend/src/assets/prompts/drama/shared/DIRECTING_CORE.md` §「单个片段的对白上限」。
 *
 * ⚠️ 历史坑：本常量曾是 35（2026-11-15 第五轮「恢复节奏」时的中间值），
 *   而第六轮已按「台词占比 0.7 与字上限自洽」拍板改为 60（故事短片 50）。
 *   35 会让**每个正常片段（40-60 字）都被误报**「超容量，需拆成 N 个片段」。
 */
export const EPISODE_DIALOGUE_MAX_CHARS = 60;

/**
 * 按创作模式取单片段对白上限。
 *
 * 2026-11-29 三模式提示词完全隔离后，三种模式的单片段对白上限统一为**物理上限 60 字**
 * （2 个对白镜 × 5-7 秒 × 6 字/秒——这是「说得多快才不念经」的物理约束，与创作模式无关）：
 * - drama（付费短剧）：60（不变）
 * - story（电影叙事）：60——新模式**不设对白密度下限**，剧本层每拍台词建议 ≤ 40 字、硬上限 60 字，
 *   片段层超过 60 字拆 episode。旧的「故事短片 50 字（对应台词占比 0.6）」随旧叠加层一并作废。
 * - mood（氛围影像）：60——默认零对白，只在偶尔有只言片语时才用得上，同样只有物理上限。
 * - 未指定模式：60
 *
 * 权威出处（按模式各一份，互不混用）：
 *   drama  → backend/src/assets/prompts/drama/shared/DIRECTING_CORE.md §「单个片段（15 秒 episode）的对白上限」
 *   story  → backend/src/assets/prompts/cinema/shared/DIRECTING_CORE.md §「一个片段（episode）的对白上限」
 *   mood   → backend/src/assets/prompts/atmosphere/shared/DIRECTING_CORE.md §「对白（氛围影像默认没有对白）」
 */
export function getEpisodeDialogueMaxChars(_creationMode?: string | null): number {
  // 三模式统一为物理上限（见上方注释）；保留入参与函数是为了三个调用方签名稳定，
  // 并让「按模式取对白上限」这件事有唯一落点——将来口径分叉时只改这里。
  return EPISODE_DIALOGUE_MAX_CHARS;
}

export interface EpisodeCapacityCheck {
  /** 本片段（episode）的对白总字数 */
  chars: number;
  /** 单个 episode 的对白上限 */
  maxChars: number;
  /** 超出上限 ⇒ 需要拆成几个 episode */
  needEpisodes: number;
  /** 超出上限（装不进一个 episode） */
  over: boolean;
}

/**
 * episode 级体检：这一拍的对白装不装得进一个 15 秒片段。
 * 超出 ⇒ 这一拍需要拆成 N 个片段（片段层会自动拆）；不拆就会念经。
 */
export function checkEpisodeDialogueCapacity(
  shots: ShotLike[] | null | undefined,
  speakerNames?: string[],
  maxChars = EPISODE_DIALOGUE_MAX_CHARS,
): EpisodeCapacityCheck {
  const chars = (shots || []).reduce(
    (sum, shot) => sum + countDialogueChars(extractShotDialogueText(shot, speakerNames)),
    0,
  );
  const needEpisodes = maxChars > 0 ? Math.max(1, Math.ceil(chars / maxChars)) : 1;
  return {
    chars,
    maxChars,
    needEpisodes,
    over: chars > maxChars,
  };
}

/** episode 级体检的可读文案 */
export function formatEpisodeCapacityWarning(
  check: EpisodeCapacityCheck,
  label = '片段',
): string {
  if (!check.over) return '';
  return `[对白容量体检] ${label} 的对白共 ${check.chars} 字，超过单个 15 秒片段的 ${check.maxChars} 字上限 —— 这一拍需要拆成 ${check.needEpisodes} 个片段才装得下；不拆就会念经（加速念白）。`;
}

/** 逐镜体检：算每个分镜的语速与是否装不下 */
export function checkShotDialogueTiming(
  shots: ShotLike[] | null | undefined,
  speakerNames?: string[],
  charsPerSecond = DIALOGUE_CHARS_PER_SECOND,
): ShotTimingCheck[] {
  return (shots || []).map((shot, i) => {
    const hasDialogueField = typeof shot?.dialogue === 'string' && shot.dialogue.trim() !== '';
    const chars = countDialogueChars(extractShotDialogueText(shot, speakerNames));
    const duration = Number(shot?.duration) || 0;
    const requiredSeconds = requiredDialogueSeconds(chars, charsPerSecond);
    return {
      index: i + 1,
      chars,
      duration,
      requiredSeconds,
      charsPerSecond: duration > 0 ? chars / duration : 0,
      over: chars > 0 && requiredSeconds > duration + 0.01,
      // dialogue 字段缺失 ⇒ 无法核算（既不是"没有对白"，也不能当成 0 字放行）
      unknown: !hasDialogueField,
    };
  });
}

/**
 * 片段整体：台词需要的总时长比分镜时长之和多出多少秒。
 * 返回 0 表示分镜时长已经装得下所有台词。
 */
export function dialogueOverrunSeconds(
  shots: ShotLike[] | null | undefined,
  speakerNames?: string[],
  charsPerSecond = DIALOGUE_CHARS_PER_SECOND,
): number {
  return checkShotDialogueTiming(shots, speakerNames, charsPerSecond).reduce(
    (sum, c) => sum + Math.max(0, c.requiredSeconds - c.duration),
    0,
  );
}

/** 把体检结果拼成一行可读的日志（给 console.warn 用） */
export function formatDialogueTimingWarning(
  checks: ShotTimingCheck[],
  label = '片段',
  charsPerSecond = DIALOGUE_CHARS_PER_SECOND,
): string {
  const over = checks.filter((c) => c.over);
  const unknown = checks.filter((c) => c.unknown);
  if (over.length === 0 && unknown.length === 0) return '';
  const parts: string[] = [];
  if (over.length > 0) {
    const detail = over
      .map(
        (c) =>
          `镜${c.index} ${c.chars}字/${c.duration}s(需${c.requiredSeconds.toFixed(1)}s, ${c.charsPerSecond.toFixed(1)}字/秒)`,
      )
      .join('; ');
    parts.push(
      `${label} 有 ${over.length} 个分镜的台词装不进时长（按 ${charsPerSecond} 字/秒折算）：${detail} —— 成片会出现加速念白（念经），请拆分该节拍或精简对白`,
    );
  }
  if (unknown.length > 0) {
    parts.push(
      `${label} 有 ${unknown.length} 个分镜缺 dialogue 字段，无法核算台词时长（镜${unknown
        .map((c) => c.index)
        .join('、')}）`,
    );
  }
  return `[对白时长体检] ${parts.join('；')}`;
}
