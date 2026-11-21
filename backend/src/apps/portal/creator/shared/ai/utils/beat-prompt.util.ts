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

/** 切出末尾的易崩锚点指令 */
function splitAnchorSuffix(base: string): { head: string; tail: string } {
  let idx = -1;
  for (const anchor of ANCHOR_SUFFIXES) {
    const i = base.lastIndexOf(anchor);
    if (i > idx) idx = i;
  }
  if (idx < 0) return { head: base, tail: '' };
  return { head: base.slice(0, idx), tail: base.slice(idx) };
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
    const text = trimTail(seg.text);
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
