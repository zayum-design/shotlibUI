/**
 * 片段复读检测与去重（2026-11-16；2026-11-21 复审修正）
 *
 * 事故：模型在长输出里**复读了剧本的后半段** ⇒ 一集产出 74 个 episode（正常 12-24 个），
 * 整集 JSON 近 100 万字符 ⇒ **撞模型输出预算被截断** ⇒ 成片一半是重复画面。
 * 成因：把「每 episode 对白上限」定得过小 ⇒ 一拍被拆成 2-3 个 episode ⇒ 输出量 ×3。
 *
 * 这里做**自愈兜底**：用剧本节拍做锚点，把每个 episode 归到它演的那一拍，
 * 同一拍内若某 episode 的台词**已被前面的 episode 全部覆盖** ⇒ 判定为复读 ⇒ 丢弃。
 *
 * 为什么用剧本做锚点而不是 episode 之间的相似度：
 * - 剧本是唯一事实源（episode 自己不可信——复读的那一遍措辞会略变）
 * - 归组精确，不会把「同一场里不同台词」误判成复读
 * - 判据可复核：被删的 episode，其台词一定能在更早的同拍 episode 里找到
 *
 * ── 2026-11-21 复审修的三处（都是「判据写反」型缺陷）────────────────────────
 * ① **归一化只保留 CJK ⇒ 纯外文/纯数字台词归一后成空串** ⇒ 空串进 `seen` ⇒
 *    覆盖判定 `n.includes('')` **恒为 true** ⇒ 该拍之后**每个 episode 都被当复读丢弃**
 *    （只留一行 warn 日志）⇒ 成片缺一大段剧情。修法：空串**不参与**覆盖判定、
 *    **不进** `seen`；覆盖判定另加**长度门槛**（两句长度须接近 ≥80% 才算同一句）。
 * ② **兜底拿 `description`（旁白叙述）当台词比对** ⇒ 旁白之间措辞重叠概率远高于台词
 *    ⇒ 正常 episode 被误删。修法：`dialogue` 缺失时改从 `shot.beats[].text` 的
 *    `{对白}` 提取（与 `enrichEpisodes` 兜底口径一致），**不回退 description**。
 * ③ **剧本侧把裸叙述行按句末标点切进拍文本集合** ⇒ 归拍命中叙述、同拍内互相包含
 *    放大误删。修法：`extractDialogueTexts(text, strict)` 加 strict 参数，
 *    strict 时**只保留「角色前缀」或「引号包裹」的台词行**，裸叙述行丢弃；
 *    剧本侧与 episode 侧统一走 strict（口径一致 ⇒ 匹配才准）。
 */

export interface EpisodeLike {
  title?: string;
  description?: string;
  shots?: Array<{
    dialogue?: string | null;
    beats?: Array<{ text?: string; [k: string]: unknown }>;
    [k: string]: unknown;
  }>;
  [k: string]: unknown;
}

/** 按句末标点切句（保留标点） */
function splitSentences(seg: string): string[] {
  return seg
    .split(/(?<=[。？！])/)
    .map((s) => s.replace(/^[，,。、\s]+/, '').trim())
    .filter((s) => s.length >= 4);
}

/**
 * 从一段对白文本里切出「角色：台词」的台词正文（不含说话人前缀）
 *
 * @param strict true 时**只保留「角色前缀」或「引号包裹」的台词行**，
 *   裸叙述行（没有角色前缀、也没有引号）直接丢弃 —— 它是叙述不是台词。
 *   剧本侧（拍文本）与 episode 侧的 beats 兜底**统一走 strict**（口径一致 ⇒ 匹配才准）。
 *   ⚠️ `shot.dialogue` 字段是**纯台词**（无角色前缀、无引号），对它**不能**用 strict，
 *   否则整段被丢弃 ⇒ 复读检测彻底失效。
 */
function extractDialogueTexts(text: string, strict = false): string[] {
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
    // 裸叙述行不是台词 ⇒ strict 下丢弃
    if (strict) continue;
    // 否则按句末标点切（一句台词可能含多个句子）
    out.push(...splitSentences(body));
  }
  return out;
}

/**
 * 从 shot 的机位段（beats）里提取对白
 *
 * 契约形态：段文本里内嵌 `{完整对白}` ⇒ 直接取花括号内容；
 * 没有花括号时退回 strict 提取（只认「角色前缀」或「引号包裹」的台词行）。
 */
function extractDialogueFromBeats(shot: any): string[] {
  const beats = Array.isArray(shot?.beats) ? shot.beats : [];
  const out: string[] = [];
  for (const b of beats) {
    const text = typeof b?.text === 'string' ? b.text : '';
    if (!text) continue;
    const braced = [...text.matchAll(/\{([^{}\n]*)\}/g)]
      .map((m) => (m[1] || '').trim())
      .filter(Boolean);
    if (braced.length > 0) {
      out.push(...braced);
      continue;
    }
    out.push(...extractDialogueTexts(text, true));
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
    // 兜底：**不回落 description**（旁白叙述的措辞重叠概率远高于台词 ⇒ 误删）
    // 改从机位段 beats 的 {对白} 提取（与 enrichEpisodes 兜底口径一致）
    for (const sh of ep.shots || []) {
      parts.push(...extractDialogueFromBeats(sh));
    }
  }
  return parts;
}

/** 解析剧本 → 每个 `【片段节拍N】` 的台词正文集合 */
export function parseScriptBeatTexts(script: string): string[][] {
  if (!script) return [];
  const parts = script.split(/【\s*片段节拍\s*\d+\s*】/);
  // parts[0] 是第一拍之前的前言；parts[1..] 依次是各拍的正文
  return parts.slice(1).map((body) => {
    // 用与 episode 侧同一套提取逻辑（strict：口径一致 ⇒ 匹配才准）——
    // strict 只认「引号包裹」的台词行，裸叙述行不进拍文本集合
    // （否则归拍会命中叙述、同拍内互相包含放大误删）。
    //
    // ⚠️ 不做「strict 取空就回退宽松」的兜底：实测宽松提取会把裸叙述行放回拍集合
    //   （正是本条要消除的误删来源），且 splitSentences 的 4 字下限会把短台词切碎
    //   ⇒ 归拍照样匹配不上 ⇒ 兜底既没恢复保护、又重新引入了误删。
    //   代价是「脚本没用「」包裹对白」的那一拍**检测不到复读**——
    //   故在 dedupRepeatedEpisodes 里对「空拍」打 warn，让保护失效**可见**而非静默。
    return extractDialogueTexts(body, true);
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
  // ⚠️ 「空拍」= 这一拍没取到任何引号台词（脚本没用「」包裹对白，或该拍确实无台词）
  // ⇒ 该拍的 episode 归不回来 ⇒ **这一拍不做复读检测**（保护局部失效）。
  // 必须让它**可见**：否则「一集 74 个 episode」的复读事故会静默重演。
  const emptyBeats = beats
    .map((b, i) => (b.length === 0 ? i + 1 : 0))
    .filter((n) => n > 0);
  if (emptyBeats.length > 0) {
    console.warn(
      `[episode-dedup] 有 ${emptyBeats.length}/${beats.length} 个剧本拍未取到台词文本` +
        `（拍号 ${emptyBeats.join(',')}）⇒ 这些拍不做复读检测。` +
        `若脚本未按契约用「」包裹对白，请检查剧本格式。`,
    );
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
    // ⚠️ 归一化后为空的文本（纯外文/纯数字台词）**不参与**覆盖判定：
    //   `n.includes('')` 恒为 true ⇒ 一旦空串进 seen，后面每个 episode 都会被判复读。
    const normalizedTexts = texts.map(normalize).filter((n) => n.length > 0);
    if (normalizedTexts.length === 0) {
      // 没有可比对的中文台词 ⇒ 不判复读（本 episode 保留，且不入 seen）
      kept.push(ep);
      return;
    }
    const seen = seenByBeat.get(beat) || [];
    const covered =
      seen.length > 0 &&
      normalizedTexts.every((n) =>
        seen.some((s) => {
          if (!s) return false;
          // 长度门槛：两句长度必须接近（≥80%）才算同一句
          // （否则「我知道了」会被「我知道了，你终于肯开口了」这种包含关系误判）
          const longer = Math.max(n.length, s.length);
          const shorter = Math.min(n.length, s.length);
          if (shorter < longer * 0.8) return false;
          return s.includes(n) || n.includes(s);
        }),
      );
    if (covered) {
      details.push({ index: i, beat: beat + 1, title: String(ep.title || '') });
      return; // 复读 ⇒ 丢弃
    }
    // 空串不入 seen（否则会污染后续所有 episode 的覆盖判定）
    seen.push(...normalizedTexts);
    seenByBeat.set(beat, seen);
    kept.push(ep);
  });
  return { episodes: kept, removed: details.length, details };
}
