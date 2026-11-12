/**
 * 剧本对白归属（2026-11-12）
 *
 * ── 为什么需要它（真实事故） ──
 * 分镜正文里出现过这种写法：
 *   「@李艾艾偏过脸看了一眼@李莉莉，眉梢舒展开来，说{我能走，你别把我当病人。}」
 * 这句台词的说话人是**李艾艾**，但「李莉莉」离 `{对白}` 更近 ——
 * 下游（配音绑定 / H3 说话人归属 / 视频模型自己读提示词）都按"最近的那个名字"判定
 * ⇒ **台词被算到李莉莉头上**，出片就串台词。
 *
 * 实测（stable 环境一次真实产出，105 句对白）：
 *   段内只有 1 个角色名（无歧义）= 44 句；**段内 ≥2 个角色名（有歧义风险）= 59 句（56%）**。
 *   ⇒ 不能靠"解析正文猜说话人"，也不该指望模型每次都把名字写在紧邻位置。
 *
 * ── 解法 ──
 * **剧本才是权威**：剧本里"谁说的"是写死的（`角色名：「台词」`）。
 * ① 解析剧本 → 台词 → 说话人 映射；
 * ② 对正文里每句 `{对白}` 查表拿到**权威说话人**；
 * ③ 若正文里离 `{对白}` 最近的角色名 ≠ 权威说话人 ⇒ **在说话动词前补上权威说话人的标记**，
 *    让正文本身变成无歧义的（视频模型读得对、配音绑得对）。
 *
 * 只做"补标记"，不删除/改写任何模型写的内容 —— 最小干预、最大确定性。
 */

/** 剧本里的对白行：`角色名：台词` / `角色名：「台词」` / `角色名：“台词”`（与前端 `parseScriptDialogues` 同格式） */
const SCRIPT_DIALOGUE_RE =
  /^\s*([^\s：「'"“‘【#·（(]{1,14})\s*[：:]\s*(?:「([^」\n]+)」|『([^』\n]+)』|"([^"\n]+)"|'([^'\n]+)'|“([^”\n]+)”)\s*(?:[（(][^）)]*[）)])?\s*$/;

/** 正文里的角色标记：`@角色:名(年龄,形象照名)@` */
const ROLE_MARKER_RE = /@角色[:：]([^@]{1,200}?)@/g;

/**
 * 说话动词（**必须是词组，不能是单字** —— 单字会误命中：
 * 「低声」里的「声」、「开口」里的「开」都会被当成说话动词，把补写位置顶到句首）。
 * 长的排前面 ⇒ 最长匹配优先（「一字一顿说」不会被截成「说」）。
 */
const SPEAK_VERB_PHRASES = [
  '一字一顿说', '咬牙喊', '低声说', '沉声说', '冷声说', '开口说',
  '低语', '嘟囔', '强调', '嘶吼', '呢喃', '嘀咕', '喊道', '低声', '开口',
  '说', '喊', '问', '答', '念', '吼', '叫', '哼',
];

export interface DialogueSpeakerFixResult {
  /** 修正后的正文 */
  text: string;
  /** 查到剧本说话人的对白数 */
  checked: number;
  /** 本来就对（最近的名字已是说话人） */
  ok: number;
  /** 补写了说话人标记的对白数 */
  fixed: number;
  /** 剧本里找不到这句台词的对白数 */
  missing: number;
}

/**
 * 台词归一化：用于正文 `{对白}` 与剧本行匹配。
 * 只去掉空白与尾部标点差异 —— 台词内容本身必须逐字一致（合同要求）。
 */
export function normalizeDialogueText(text: string): string {
  return (text || '')
    .replace(/\s+/g, '')
    .replace(/[，。！？、；：…—\-~,.!?;:"'“”‘’「」『』（）()]+$/g, '')
    .trim();
}

/**
 * 解析剧本 → 「台词归一化文本 → 说话人名」。
 * 同一句台词出现在多处时，**先出现的说话人优先**（剧本顺序即剧情顺序）。
 */
export function parseScriptDialogueSpeakers(script: string): Map<string, string> {
  const map = new Map<string, string>();
  if (!script) return map;
  for (const rawLine of script.split('\n')) {
    const m = rawLine.match(SCRIPT_DIALOGUE_RE);
    if (!m) continue;
    const name = (m[1] || '').trim();
    const text = (m[2] ?? m[3] ?? m[4] ?? m[5] ?? m[6] ?? '').trim();
    if (!name || !text) continue;
    const key = normalizeDialogueText(text);
    if (!key) continue;
    if (!map.has(key)) map.set(key, name);
  }
  return map;
}

/** 从正文里取「离某位置最近的角色名」（标记里的名字，去掉年龄/形象照段） */
function lastRoleName(text: string): string {
  let name = '';
  for (const m of text.matchAll(ROLE_MARKER_RE)) {
    const body = m[1] || '';
    const paren = body.match(/^(.*?)[（(][^（）()]*[）)]\s*$/);
    name = (paren ? paren[1] : body).trim();
  }
  return name;
}

/**
 * 找到「该把说话人插在哪」——说话动词之前。
 * 找不到动词就插在 `{` 之前（此时读作「…@角色:某人@{台词}」）。
 */
function findInsertPos(before: string): number {
  const window = before.slice(-20);
  const base = before.length - window.length;
  let best = -1;
  for (const verb of SPEAK_VERB_PHRASES) {
    const idx = window.lastIndexOf(verb);
    // 更靠后的优先；同位置取更长的词组
    if (idx > best || (idx === best && idx >= 0 && best >= 0)) {
      if (idx > best) best = idx;
    }
  }
  if (best < 0) return before.length;
  return base + best;
}

/**
 * 用剧本口径修正正文里每句 `{对白}` 的说话人。
 *
 * - 最近的角色名已是权威说话人 ⇒ 不动；
 * - 不是 ⇒ 在说话动词前补上 `@角色:说话人@`，让正文无歧义；
 * - 剧本里查不到这句台词 ⇒ 不动（模型自创或改写了台词，另行由自检处理）。
 */
export function fixDialogueSpeakers(
  prompt: string,
  speakers?: Map<string, string>,
): DialogueSpeakerFixResult {
  const result: DialogueSpeakerFixResult = {
    text: prompt,
    checked: 0,
    ok: 0,
    fixed: 0,
    missing: 0,
  };
  if (!prompt || !speakers || speakers.size === 0) return result;

  // 从后往前处理，避免前面插入导致后面位置漂移
  const matches = [...prompt.matchAll(/\{([^{}]*)\}/g)];
  let out = prompt;
  for (let i = matches.length - 1; i >= 0; i--) {
    const m = matches[i];
    const inner = m[1] || '';
    const speaker = speakers.get(normalizeDialogueText(inner));
    if (!speaker) {
      result.missing += 1;
      continue;
    }
    result.checked += 1;
    const before = out.slice(0, m.index!);
    if (lastRoleName(before) === speaker) {
      result.ok += 1;
      continue;
    }
    const at = findInsertPos(before);
    out = `${out.slice(0, at)}@角色:${speaker}@${out.slice(at)}`;
    result.fixed += 1;
  }
  result.text = out;
  return result;
}
