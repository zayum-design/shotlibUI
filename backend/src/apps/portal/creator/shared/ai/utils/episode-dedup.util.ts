/**
 * 片段复读检测与去重（2026-11-16）
 *
 * 事故：模型在长输出里**复读了剧本的后半段** ⇒ 一集产出 74 个 episode（正常 12-24 个），
 * 整集 JSON 近 100 万字符 ⇒ **撞模型输出预算被截断** ⇒ 成片一半是重复画面。
 * 成因：把「每 episode 对白上限」定得过小 ⇒ 一拍被拆成 3-4 个 episode ⇒ 输出量 ×3。
 *
 * 这里做**自愈兜底**：用剧本节拍做锚点，把每个 episode 归到它演的那一拍，
 * 同一拍内若某 episode 的台词**已被前面的 episode 全部覆盖** ⇒ 判定为复读 ⇒ 丢弃。
 *
 * 为什么用剧本做锚点而不是 episode 之间的相似度：
 * - 剧本是唯一事实源（episode 自己不可信——复读的那一遍措辞会略变）
 * - 归组精确，不会把「同一场里不同台词」误判成复读
 * - 判据可复核：被删的 episode，其台词一定能在更早的同拍 episode 里找到
 */

export interface EpisodeLike {
  title?: string;
  description?: string;
  shots?: Array<{ dialogue?: string | null; [k: string]: unknown }>;
  [k: string]: unknown;
}

/** 按句末标点切句（保留标点） */
function splitSentences(seg: string): string[] {
  return seg
    .split(/(?<=[。？！])/)
    .map((s) => s.replace(/^[，,。、\s]+/, '').trim())
    .filter((s) => s.length >= 4);
}

/** 从一段对白文本里切出「角色：台词」的台词正文（不含说话人前缀） */
function extractDialogueTexts(text: string): string[] {
  if (!text) return [];
  const out: string[] = [];
  for (const rawLine of text.split(/\n+/)) {
    const line = rawLine.trim();
    if (!line) continue;
    // 剥掉**行首**的角色名前缀（形如「赵木木：」）——
    // ⚠️ 只能剥行首：台词里也可能出现冒号（"韩大炮：你把老娘当猴耍是不是！"里的"韩大炮"是被喊的名字）
    const prefix = line.match(/^[一-龥]{2,6}\s*[：:]\s*(.+)$/);
    const body = prefix ? prefix[1].trim() : line;
    if (!body) continue;
    // 引号包裹 ⇒ 取引号内
    const quoted = body.match(/[「『"“]([^」』"”]{4,60})[」』"”]/);
    if (quoted) {
      out.push(quoted[1].trim());
      continue;
    }
    // 否则按句末标点切（一句台词可能含多个句子）
    out.push(...splitSentences(body));
  }
  return out;
}

/** episode 的全部台词正文 */
export function episodeDialogueTexts(ep: EpisodeLike): string[] {
  const parts: string[] = [];
  for (const sh of ep.shots || []) {
    const d = (sh as any)?.dialogue;
    if (typeof d === 'string' && d.trim()) parts.push(...extractDialogueTexts(d));
  }
  if (parts.length === 0) {
    const t = typeof ep.description === 'string' ? ep.description : '';
    if (t) parts.push(...extractDialogueTexts(t));
  }
  return parts;
}

/** 解析剧本 → 每个 `【片段节拍N】` 的台词正文集合 */
export function parseScriptBeatTexts(script: string): string[][] {
  if (!script) return [];
  const parts = script.split(/【\s*片段节拍\s*\d+\s*】/);
  // parts[0] 是第一拍之前的前言；parts[1..] 依次是各拍的正文
  return parts.slice(1).map((body) => {
    // 用与 episode 侧同一套提取逻辑（口径一致 ⇒ 匹配才准）
    return extractDialogueTexts(body);
  });
}

function normalize(s: string): string {
  return (s || '').replace(/[^一-龥]/g, '');
}

/**
 * 把一个 episode 归到它演的剧本拍（按最长匹配台词）；归不上的返回 -1。
 */
function matchBeat(ep: EpisodeLike, beats: string[][]): number {
  const texts = episodeDialogueTexts(ep);
  if (texts.length === 0) return -1;
  let best = -1;
  let bestLen = 0;
  for (let i = 0; i < beats.length; i++) {
    const joined = beats[i].map(normalize).join('');
    if (!joined) continue;
    for (const t of texts) {
      const n = normalize(t);
      if (n.length >= 4 && joined.includes(n) && n.length > bestLen) {
        bestLen = n.length;
        best = i;
      }
    }
  }
  return best;
}

export interface DedupResult {
  episodes: EpisodeLike[];
  /** 被判定为复读而丢弃的 episode 数 */
  removed: number;
  /** 明细：{ index, beat, title }（index 为原数组下标） */
  details: Array<{ index: number; beat: number; title: string }>;
}

/**
 * 复读去重：同一剧本拍内，后出现的 episode 若台词已被前面的 episode 全部覆盖 ⇒ 丢弃。
 * 保留最早出现的那个（它通常更完整）。
 */
export function dedupRepeatedEpisodes(
  episodes: EpisodeLike[] | null | undefined,
  script: string,
): DedupResult {
  const list = Array.isArray(episodes) ? episodes : [];
  const beats = parseScriptBeatTexts(script);
  if (beats.length === 0 || list.length === 0) {
    return { episodes: list, removed: 0, details: [] };
  }
  const kept: EpisodeLike[] = [];
  const seenByBeat = new Map<number, string[]>();
  const details: DedupResult['details'] = [];
  list.forEach((ep, i) => {
    const beat = matchBeat(ep, beats);
    if (beat < 0) {
      kept.push(ep);
      return;
    }
    const texts = episodeDialogueTexts(ep);
    if (texts.length === 0) {
      kept.push(ep);
      return;
    }
    const seen = seenByBeat.get(beat) || [];
    const covered =
      seen.length > 0 &&
      texts.every((t) => {
        const n = normalize(t);
        return seen.some((s) => s.includes(n) || n.includes(s));
      });
    if (covered) {
      details.push({ index: i, beat: beat + 1, title: String(ep.title || '') });
      return; // 复读 ⇒ 丢弃
    }
    seen.push(...texts.map(normalize));
    seenByBeat.set(beat, seen);
    kept.push(ep);
  });
  return { episodes: kept, removed: details.length, details };
}
