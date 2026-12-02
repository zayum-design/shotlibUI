/**
 * 机位段（beats）合成工具（2026-11-12）
 *
 * ── 为什么是它（真实调用日志实测，dev 2026-11-12 14:23 的那次 IR） ──
 *   1. 模型**照抄了 schema**：39 个分镜全部输出 `"subShots": []` —— 它接受了字段，
 *      却判定"这个镜头不需要拆"（可选数组 + 空数组 = 它认为的合法答案）；
 *      连范文里已经填好的示例都没抄。
 *   2. 同一批产出里，它把剧本一整拍**塞进一个散文长句**：
 *      「镜头1：中景固定，…，@角色:东施-青年@捂着胸口，脚步虚浮地从路那头挪过来，脸色灰白，
 *        几个挑担村妇迎面撞上，担子一撂把路堵住，东施-青年的脚步从拖沓到停住…」
 *      —— **三件事一句**。散文里没有"句"的槽位，它就没法分段。
 *   3. 前 5 轮「请在正文里分段」的规则全部落空（0/27 → 0/39）：
 *      「一个镜头 = 一个机位」是模型的强先验，正文祈使句改不动它。
 *
 * ── 因此：把"分段"从**设计题**换成**转录题** ──
 *   模型不再被问"这个镜头该怎么切"（设计题，它会选"不切"），
 *   而是被问"这个 shot 覆盖剧本里的哪几句，每句用什么机位"（转录题，它擅长）。
 *   段数由**剧本句数**决定（客观事实），不由模型的取舍决定。
 *
 * ── 契约（向后兼容：beats 缺省 ⇒ 逐字沿用模型原 prompt） ──
 *   shot.beats = [
 *     { scriptLine: "东施捂着胸口，脚步虚浮地从路那头挪过来", camera: "中景固定", text: "…" },
 *     { scriptLine: "几个挑担村妇迎面撞上，担子一撂把路堵住", camera: "过肩镜头", text: "…" },
 *   ]
 *   - scriptLine：本段对应的**剧本原句**（供后端做覆盖核对，可缺省）
 *   - camera   ：第 1 段 = 本镜头的景别+运镜（如「中景固定」）；第 2 段起 = 具名景别
 *   - text     ：该段画面化描述（含 @角色 令牌、{对白}、易崩锚点指令）
 */

/** 具名景别白名单（用于统计与校验） */
const NAMED_SHOTS = [
  '大特写',
  '特写',
  '近景',
  '中近景',
  '中景',
  '远景',
  '全景',
  '过肩镜头',
  '主观镜头',
  '跟拍',
  '环绕',
  '俯拍',
  '仰拍',
];

/** 末尾易崩锚点指令（合成时保持在最后） */
const ANCHOR_SUFFIXES = [
  '保持面部特征稳定一致',
  '手部结构正常，五指分明',
  '道具位置与形态固定',
  '两人位置关系固定，左右不互换',
  '运动模糊自然，肢体不扭曲',
];

/** 去掉首尾空白与句末标点 */
function trimTail(text: string): string {
  return text.replace(/[，。；、,.;\s]+$/, '');
}

/** 归一化机位名：去「镜头N：」前缀、去尾部冒号 */
function normalizeCamera(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return raw
    .replace(/^镜头\s*\d+\s*[：:]\s*/, '')
    .replace(/[：:]\s*$/, '')
    .trim();
}

/** 正则转义（camera 是模型写的中文串，按字面匹配） */
function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * 剥掉机位段 `text` 开头对 `camera` 的复述。
 *
 * 2026-12-01 实测：模型常把机位再写一遍（「中景固定，与上一镜同一机位：…」
 * 「大特写固定，大特写固定，画面只装得下…」），而机位已由系统拼在正文最前面
 * ⇒ 成片提示词里出现重复的机位。只剥「机位 + 分隔符」这一种开头，其余一字不动。
 */
function stripLeadingCamera(text: string, camera: string): string {
  const cam = camera.trim();
  if (!cam) return text;
  const re = new RegExp(
    `^${escapeRegExp(cam)}\\s*(?:[：:]|[，,；;])\\s*`,
    'u',
  );
  let out = text;
  // 模型可能连写两三遍（「大特写固定，大特写固定，画面只装得下…」）⇒ 逐层剥，最多 3 层；
  // 再剥就空了（整段只有机位）则停手保留原样，不让这一镜变成空正文
  for (let i = 0; i < 3; i++) {
    const next = out.replace(re, '');
    if (next === out || !next.trim()) break;
    out = next;
  }
  return out;
}

/** 「(保持) + 锚点」出现在一段文本的末尾（其后只允许标点 / 空白）；捕获组 1 = 锚点原文 */
function anchorAtEndRegExp(): RegExp {
  return new RegExp(
    `\\s*[，,；;、]?\\s*(?:保持)?\\s*(${ANCHOR_SUFFIXES.map(escapeRegExp).join('|')})\\s*[。.]?\\s*$`,
    'u',
  );
}

/**
 * 切出末尾的易崩锚点指令。
 *
 * 2026-12-01 复核修正（真实产出 + 边界探针逐条过）：
 * ① 只按「最后一条锚点」切，会在两种情况下留下残片——模型连写两条
 *    （「保持面部特征稳定一致，保持手部结构正常，五指分明」）⇒ 前一条被留在正文里，
 *    最后一条锚点之前还挂着一个「保持，」；锚点前带了「保持」而白名单原文不含
 *    （「保持两人位置关系固定，左右不互换」）⇒ head 末尾留下「保持，」。
 *    这里从末尾反复剥离「(保持) + 锚点」与悬挂的「保持」，摘下来的锚点并入 tail（仍固定在最后）。
 * ② 锚点不在文本末尾（写在段首或句中）时**不切**：旧实现按「最后一次出现」切，
 *    锚点在段首时 head 为空 ⇒ 整镜正文被丢掉；锚点在句中时锚点及其后的正文被整体挪到末尾。
 *    不在末尾的锚点就是普通正文，原样保留。
 * ③ 正文恰好以光杆「保持」结尾（「姿势一直保持，保持面部特征稳定一致」）时不能把它当锚点前缀删掉：
 *    只有在「剥掉后紧接另一条锚点」，或「最后那条锚点本身不以『保持』开头且还没剥过别的锚点」时才剥。
 */
function splitAnchorSuffix(base: string): { head: string; tail: string } {
  const end = anchorAtEndRegExp().exec(base);
  if (!end) return { head: base, tail: '' };
  const last = end[1];
  const lastStartsWithKeep = last.startsWith('保持');
  let head = base.slice(0, end.index);
  const extras: string[] = [];
  const anchorTail = anchorAtEndRegExp();
  for (;;) {
    const t1 = head.replace(/[，。；、,.;\s]+$/, '');
    const t2 = t1.replace(/保持$/, '').replace(/[，。；、,.;\s]+$/, '');
    const m2 = anchorTail.exec(t2);
    const useT2 = m2 ? t2 : !lastStartsWithKeep && extras.length === 0 ? t2 : t1;
    const m = useT2 === t2 ? m2 : anchorTail.exec(useT2);
    if (!m) {
      head = useT2;
      break;
    }
    extras.unshift(m[1]);
    head = useT2.slice(0, m.index);
  }
  return { head, tail: [...extras, last].join('，') };
}

/** 一段机位段（归一化后） */
export interface Beat {
  scriptLine: string;
  camera: string;
  text: string;
}

/**
 * 画面分层（前景 / 后景）——归一化后的结构
 *
 * 2026-11-12 新增：画面分层是**结构化槽位**而不是正文祈使句。
 * 实测（dev 2026-11-12 15:07 那次 IR，29 个分镜）：
 *   - 提示词里**有**「前景」「后景」「虚化」的分镜 = 0 / 29（0%）；
 *   - 同一份提示词里**清单列出**的规则（角色标记 100%、镜头参数 97%、微表情 93%）
 *     全部有落地率。
 * ⇒ 结论：**只在共享合同里写「要分层」是落不了地的**，必须给模型一个**槽位**。
 *   （模型会照抄 schema 的形状——`beats` 字段 29/29 填了，只是段数照抄范文的 1 段。）
 *
 * 中景不设字段：主体（中景）本来就写在机位段正文里，再加一个字段只会重复。
 */
export interface ShotLayers {
  /** 前景：最近的遮挡物（是什么 + 虚实 + 压住画面哪一角） */
  foreground: string;
  /** 后景：环境内容 + 光源方向/色温 */
  background: string;
}

/**
 * 归一化模型输出的机位段数组（过滤脏数据）。
 * @returns 归一化后的段数组；无有效段时返回空数组
 */
export function normalizeBeats(beats: unknown): Beat[] {
  if (!Array.isArray(beats)) return [];
  const out: Beat[] = [];
  for (const item of beats) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const text = typeof rec.text === 'string' ? rec.text.trim() : '';
    if (!text) continue;
    out.push({
      scriptLine:
        typeof rec.scriptLine === 'string' ? rec.scriptLine.trim() : '',
      camera: normalizeCamera(rec.camera),
      text,
    });
  }
  return out;
}

/**
 * 归一化画面分层字段（过滤脏数据）。
 *
 * @returns 有前景或后景时返回归一化结果；两层都空时返回 null（不注入任何内容）
 */
export function normalizeLayers(raw: unknown): ShotLayers | null {
  if (!raw || typeof raw !== 'object') return null;
  const rec = raw as Record<string, unknown>;
  const pick = (v: unknown): string =>
    typeof v === 'string'
      ? v
          .replace(/^\s*(前景|后景)\s*[:：]\s*/, '') // 剥掉模型照抄 schema 描述带的前缀
          .replace(/[，。；、,.;\s]+$/, '')
          .trim()
      : '';
  const foreground = pick(rec.foreground);
  const background = pick(rec.background);
  if (!foreground && !background) return null;
  return { foreground, background };
}

/**
 * 从机位段数组合成完整分镜提示词。
 *
 * @param beats 模型输出的机位段数组（可缺省/脏）
 * @param shotIndex 该分镜在片段内的序号（从 0 开始）——用于「镜头N：」前缀
 * @param fallback 无有效 beats 时返回的原文（通常是模型写的 prompt）
 * @param layers 画面分层（前景/后景）——缺省或脏数据时不注入（行为与改动前逐字相同）
 * @param emotionWord 本镜声明的情绪词条——**声明了却没写进正文时兜底注入**
 *   （实测：模型 100% 声明、只有 64% 真写进正文 ⇒ 声明必须等于落地）
 * @returns 合成后的提示词；beats 不可用时**逐字**返回 fallback
 */
export function composePromptFromBeats(
  beats: unknown,
  shotIndex: number,
  fallback: string,
  layers?: ShotLayers | null,
  emotionWord?: string,
): string {
  const base = typeof fallback === 'string' ? fallback : '';
  const segs = normalizeBeats(beats);
  if (segs.length === 0) return base;
  // 第 1 段缺 camera（景别+运镜）：**不能整镜丢弃**。
  // 原因（2026-11-12 复核发现）：新契约下模型**不写** `prompt` 字段（正文由 beats 合成），
  // 于是服务层的兜底 `shot.prompt || '场景描述'` 会变成最终正文 —— 一镜只有 5 个字，镜头等于废了。
  // 而 shot 的 shotType 默认就是 medium（中景）⇒ 兜底用「中景」与分镜元数据一致，
  // 宁可猜一个机位，也不能把这一镜的内容整段丢掉。
  if (!segs[0].camera) segs[0].camera = '中景';

  // 末尾易崩锚点必须留在最后：摘出来最后再接回
  const last = segs[segs.length - 1];
  const { head: lastHead, tail: anchor } = splitAnchorSuffix(last.text);
  last.text = lastHead;

  // 情绪词兜底注入（2026-11-12）：模型声明了 `emotionWord` 却没写进正文时，
  // **把它补进最后一段** —— 有「结束于」就插在它前面（读作"…鼻尖一酸，结束于X的…"），
  // 否则追加在末尾（锚点拆分之后 ⇒ 锚点仍在最后）。
  // 这是**看不见的安全网**，不是契约：模板里不告诉模型"后端会替你写"（否则它会开始偷懒不写）。
  const emotion = typeof emotionWord === 'string' ? emotionWord.trim() : '';
  if (emotion && !segs.some((seg) => seg.text.includes(emotion))) {
    const endIdx = last.text.indexOf('结束于');
    last.text =
      endIdx > 0
        ? `${last.text.slice(0, endIdx)}${emotion}，${last.text.slice(endIdx)}`
        : last.text
          ? `${last.text}，${emotion}`
          : emotion;
  }

  const parts: string[] = [];
  // 前景去重口径与后景统一：**查全部机位段**（不是只查第 1 段）
  // 模型在第 2 段及以后写「前景：…」时，若只查第 1 段就会重复注入
  // ⇒ 合成结果里同时出现注入的前景与模型自己写的前景（两份互相矛盾）。
  const hasInlineForeground = segs.some((s) =>
    /前景\s*[:：]/.test(trimTail(s.text)),
  );
  segs.forEach((seg, i) => {
    // 机位（第 1 段的「景别 + 运镜」、第 2 段起的具名景别）由系统拼在每段最前面；
    // 模型把机位复述进 text 开头时只留系统拼的那一个（2026-12-01）
    const text = trimTail(stripLeadingCamera(seg.text, seg.camera || '中景'));
    if (!text) return;
    if (i === 0) {
      // 前景贴在镜头参数之后、主体之前 → 最终正文读作「镜头N：<机位>，前景：…，<主体>」
      // 正文里若已经出现「前景：」（模型照抄旧范文写进正文）就不再注入 —— 避免两份互相矛盾的描述
      const fg =
        layers?.foreground && !hasInlineForeground ? `前景：${layers.foreground}` : '';
      parts.push(fg ? `${seg.camera}，${fg}，${text}` : `${seg.camera}，${text}`);
    } else {
      // 后续段缺 camera 时兜底成「中景」（宁可换标签也不丢内容）
      parts.push(`${seg.camera || '中景'}：${text}`);
    }
  });
  if (parts.length === 0) return base;

  let withPrefix = `镜头${shotIndex + 1}：${parts.join('，')}`;
  // 后景收在末尾（主体之后），锚点仍在最后
  // 正文里已有「后景：」时不重复注入（否则正文里会出现两份、且文案互相矛盾）
  if (layers?.background && !/后景\s*[:：]/.test(withPrefix)) {
    withPrefix += `，后景：${layers.background}`;
  }
  return anchor ? `${withPrefix}，${anchor}` : withPrefix;
}

/** 该机位名是否是具名景别（用于日志统计） */
export function isNamedShot(camera: string): boolean {
  return NAMED_SHOTS.some((n) => camera.includes(n));
}
