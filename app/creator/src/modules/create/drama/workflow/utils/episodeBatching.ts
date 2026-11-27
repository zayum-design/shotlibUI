/**
 * 片段生成 · 分批切分（2026-11-15）
 *
 * 为什么需要：恢复"第 1-4 集"的节奏后，一集会有 **30-45 个 15 秒片段**，
 * 而片段链是**一次调用吐整集所有 episode 的 JSON**：
 *   - 实测单 episode ≈ 10,218 字符 ≈ 5,030 tokens ⇒ 30-45 个 = **15 万-23 万 tokens**
 *   - 32k 输出预算的模型（Qwen3.5-122B-4bit / MiniMax-M2.7 / kimi-k2.6）**必炸**
 *     （连今天 12 片段的 51.7k 都已超预算）
 *   - 131k（kimi-k3 / MiniMax-M3）**卡边**
 *   - 单次调用实测 130-176 秒（12 片段）⇒ 30-45 片段单次 ~300-400 秒，
 *     逼近 300 秒静默断流线（历史事故：moonshot 连接 300s 被中间层掐断）
 *
 * 所以：**按剧本节拍切批 → 逐批调用 → 合并**。
 * 后端**零改动**（generate-stream 接收任意 script 文本、返回 episodes 数组），
 * 批次只在前端切分与合并。
 *
 * 切批要点：
 *   - 以 `【片段节拍N】` 为单位切（一个节拍会被片段层拆成 2-3 个 episode）
 *   - 每个节拍所属的「场头部」（场名/时间/**场景形象照**）必须跟着该批走，
 *     否则片段层拿不到形象照引用
 */

/** 一个片段（episode）约耗多少输出 token（实测 10,218 字符 ≈ 5,030 tokens） */
export const TOKENS_PER_EPISODE = 5030;
/** 一拍（节拍）会被拆成 2-3 个 episode ⇒ 一拍约耗 12,000 tokens */
export const TOKENS_PER_BEAT = 12000;
/** 每批至少几拍（太少会让"场头部"重复注入过多） */
export const MIN_BEATS_PER_BATCH = 2;
/** 每批最多几拍（再多单次调用会逼近 300 秒静默断流线） */
export const MAX_BEATS_PER_BATCH = 6;
/** 拿不到模型输出预算时的默认批大小（3 拍 ≈ 6-9 个 episode ≈ 30-45k tokens） */
export const DEFAULT_BEATS_PER_BATCH = 3;

export interface ScriptBeat {
  /** 节拍序号（从原文解析，可能不连续） */
  no: number;
  /** 该节拍所属的场头部（场名/时间/场景形象照等，不含节拍正文） */
  sceneHeader: string;
  /** 节拍正文（含 `【片段节拍N】` 标记） */
  body: string;
}

export interface ScriptBatch {
  /** 本批的剧本文本（场头部 + 各节拍） */
  text: string;
  /** 本批覆盖的节拍序号（1 起） */
  from: number;
  to: number;
}

const BEAT_RE = /【片段节拍\s*(\d+)\s*】/g;

/**
 * 解析剧本 → 节拍列表（每个节拍带上它所属的场头部）
 *
 * ⚠️ 两处切片的边界必须严格（2026-11-17 事故）：
 *   场头部 = 「本场标题块起点 → **本场第一个节拍**起点」
 *   节拍正文 = 「本拍起点 → min(下一拍起点, **本场标题块起点**)」
 * 早前的实现把场头部切到「**当前**节拍起点」、把正文切到「**下一拍**起点」，
 *   ⇒ 同一场的第 2、3… 拍，其场头部里夹带了**前面若干拍的正文**（含【片段节拍N】标记）
 *   ⇒ 某场最后一拍的正文里夹带了**下一场的标题块**（含 `——服装描述`）
 *   ⇒ 切批时同一拍被重复注入 1.6~4.4 次 ⇒ 模型把同一拍演了多遍 ⇒ 成片剧情重复
 *      （实测第 18 集 20 拍 → 73 个片段）
 */
export function parseScriptBeats(script: string): ScriptBeat[] {
  const text = script || '';
  const matches = [...text.matchAll(BEAT_RE)];
  if (matches.length === 0) return [];

  // 场头部起点：所有 `### 场` / `## 幕` 行
  const headerStarts: number[] = [];
  const lines = text.split('\n');
  let offset = 0;
  for (const line of lines) {
    if (/^\s*#{2,3}\s*(场|幕|第)/.test(line) || /^\s*#{2,3}\s/.test(line)) {
      headerStarts.push(offset);
    }
    offset += line.length + 1;
  }

  // 每个节拍：起点、所属场头部起点
  const raw: Array<{ no: number; start: number; headerStart: number; headerIdx: number }> = [];
  for (let i = 0; i < matches.length; i++) {
    const m = matches[i];
    const start = m.index ?? 0;
    // 场头部 = 最后一个 ≤ start 的头部起点
    let headerStart = 0;
    let headerIdx = -1;
    for (let h = 0; h < headerStarts.length; h++) {
      if (headerStarts[h] <= start) {
        headerStart = headerStarts[h];
        headerIdx = h;
      } else break;
    }
    raw.push({ no: Number(m[1]) || i + 1, start, headerStart, headerIdx });
  }

  // 场头部文本 = 该场标题块起点 → **该场第一个节拍**起点
  // （同一场的所有拍共享同一份场头部 ⇒ 切批去重才会真正生效）
  const firstBeatStartOf = new Map<number, number>();
  for (const r of raw) {
    const cur = firstBeatStartOf.get(r.headerIdx);
    if (cur === undefined || r.start < cur) firstBeatStartOf.set(r.headerIdx, r.start);
  }
  // 下一场标题块起点（用于正文不跨场）
  const nextHeaderStartOf = new Map<number, number>();
  for (let h = 0; h < headerStarts.length; h++) {
    nextHeaderStartOf.set(h, headerStarts[h + 1] ?? text.length);
  }

  const beats: ScriptBeat[] = [];
  for (let i = 0; i < raw.length; i++) {
    const r = raw[i];
    const headerEnd = firstBeatStartOf.get(r.headerIdx) ?? r.start;
    const nextBeatStart = i + 1 < raw.length ? raw[i + 1].start : text.length;
    // 正文不跨到下一场：若下一场标题块在本拍与下一拍之间，正文到标题块为止
    const bodyEnd = Math.min(nextBeatStart, nextHeaderStartOf.get(r.headerIdx) ?? text.length);
    beats.push({
      no: r.no,
      sceneHeader: text.slice(r.headerStart, Math.max(r.headerStart, headerEnd)).trim(),
      body: text.slice(r.start, Math.max(r.start, bodyEnd)).trim(),
    });
  }
  return beats;
}

/**
 * 去掉场头部里的「形象照描述」，只保留「角色名：「形象照名」」。
 *
 * 为什么：片段层有一条硬规则「令牌里带了形象照名的角色**严禁再写任何服装/穿搭描述**」
 * （EPISODE_GENERATION.md）。若把剧本里的形象照描述（"——深灰色羊毛西装三件套"）一起塞进
 * 批次提示词，模型看到服装描述却又被禁止写服装 ⇒ 高概率照抄 ⇒ 换装/串装束。
 *
 * ⚠️ 正则必须**锚定在「形象照名」之后**（2026-11-21 复审 #12）：
 *   旧实现 `/(\s*——[^\n]*)/g` 会把**行内任意破折号之后的内容**全部删掉
 *   ⇒ 用在**节拍正文**上时，台词与动作被整段截断：
 *     「【片段节拍1】张三推门进来，低声说——你终于回来了。他把包扔在沙发上。」
 *     → 入批文本只剩「【片段节拍1】张三推门进来，低声说」⇒ **对白与动作静默丢失**。
 *   ⇒ 现在只剥「形象照名（以「照」结尾）+ 其后的破折号描述」，
 *     且**只用于场头部**（节拍正文不再调用本函数）。
 */
export function stripPortraitDescriptions(sceneHeader: string): string {
  if (!sceneHeader) return sceneHeader;
  // 形象照命名恒以「照」结尾（如「东施-乡村劳作照」「夜间睡衣照」）
  return sceneHeader.replace(/(「[^」]*照」)\s*——[^\n]*/g, '$1');
}

/**
 * 按节拍数把剧本切成若干批（每批带上它涉及的全部场头部，去重且保持出现顺序）
 */
export function splitScriptByBeats(script: string, beatsPerBatch: number): ScriptBatch[] {
  const beats = parseScriptBeats(script);
  if (beats.length === 0) {
    // 没有节拍标记 ⇒ 原样单批（交由后端解析，行为与从前一致）
    return [{ text: script || '', from: 1, to: 1 }];
  }
  const size = Math.max(1, Math.floor(beatsPerBatch) || MIN_BEATS_PER_BATCH);
  const batches: ScriptBatch[] = [];
  for (let i = 0; i < beats.length; i += size) {
    const group = beats.slice(i, i + size);
    const headers: string[] = [];
    for (const b of group) {
      // 场头部去掉形象照描述（防诱导模型写服装）
      // 去重按「场标题行」归一：同一场的各拍场头部文本此时已完全相等，
      // 但仍按归一键去重更稳（防止任何微小差异让同一场头部进批两次）
      const header = stripPortraitDescriptions(b.sceneHeader);
      if (!header) continue;
      const key = sceneHeaderKey(header);
      if (!headers.some((h) => sceneHeaderKey(h) === key)) headers.push(header);
    }
    batches.push({
      // ⚠️ **节拍正文不再剥形象照**（2026-11-21 复审 #12）：
      //   剥形象照的正则会截断正文里的破折号后续内容（台词与动作静默丢失）。
      //   剥形象照只对**场头部**有意义（场头部带服装描述），正文保持原样。
      text: [...headers, ...group.map((b) => b.body)].join('\n\n'),
      from: group[0].no,
      to: group[group.length - 1].no,
    });
  }
  return batches;
}

/**
 * 场头部的归一去重键：取第一行「场/幕」标题行（去掉空白与编号后缀差异）。
 * 同一场的所有拍共享同一份场头部 ⇒ 键必然相同 ⇒ 同一场只进批一次。
 */
function sceneHeaderKey(header: string): string {
  const firstLine = (header.split('\n').find((l) => /^\s*#{2,3}\s/.test(l)) || '').trim();
  return firstLine.replace(/\s+/g, '');
}

/**
 * 按模型的「正文输出预算」决定每批几拍。
 *
 * - 入参是单次调用的**正文**预算（后端 /models 下发的 outputTokenBudget，
 *   已扣掉推理模型的思考缓冲），不是 maxOutputTokens 原始值
 * - 拿不到预算（前端模型配置里没有该字段）⇒ 用默认 3 拍
 * - 预算先按「MAX_BEATS_PER_BATCH 拍」的契约上限 clamp 再乘 0.6：
 *   否则 384k 模型会算出 6 拍 = 72k 正文把预算吃满，思考一点余量都没有
 * - 留 40% 余量给 JSON 结构、台词与不可预测的部分
 */
export function pickBeatsPerBatch(outputTokenBudget?: number): number {
  const raw = Number(outputTokenBudget);
  if (!Number.isFinite(raw) || raw <= 0) return DEFAULT_BEATS_PER_BATCH;
  // 契约上限：所有模型每批最多按 MAX_BEATS_PER_BATCH 拍计预算（与后端 EPISODE_GENERATION_MAX_TOKENS 同源）
  const clamped = Math.min(raw, MAX_BEATS_PER_BATCH * TOKENS_PER_BEAT);
  const budget = Math.floor(clamped * 0.6);
  const byBudget = Math.floor(budget / TOKENS_PER_BEAT);
  return Math.min(
    MAX_BEATS_PER_BATCH,
    Math.max(MIN_BEATS_PER_BATCH, byBudget || MIN_BEATS_PER_BATCH),
  );
}

/**
 * 合并多批的 episodes：按批顺序拼接，把 index 重排为 0..N-1
 * （index 由前端在 processGeneratedEpisode 时分配 ⇒ 必须在此处连续），
 * **并重写 title 里的序号前缀**（模型按「本批第几个」编号，合并后会重复错乱）。
 *
 * ⚠️ **批次边界的 isDerivative 修正**（2026-11-21 复审 M1）：
 *   后端按**单次响应内**的下标算衍生标记（`index > 0` 才可能是衍生）⇒
 *   每批的第 0 个片段被判「非衍生」⇒ 批次边界的「上一片段尾帧 → 本片段首帧」
 *   变成硬切而非续接转场 —— 恰好是分批要修的「批次边界画面断裂」在视频侧仍在。
 *   ⇒ 合并时记录每批的起始下标：批次边界那一段若声明 `continuesFromPrevious === true`
 *   ⇒ 修正为 `isDerivative: true`。
 */
export function mergeBatchEpisodes(batches: any[][]): any[] {
  const merged: any[] = [];
  /** 每批在 merged 里的起始下标 */
  const batchStarts: number[] = [];
  for (const list of batches) {
    if (!Array.isArray(list)) continue;
    batchStarts.push(merged.length);
    merged.push(...list);
  }
  // 批次边界修正：第 2 批及以后的第 0 个片段
  for (const start of batchStarts) {
    if (start <= 0) continue;
    const ep = merged[start];
    if (ep && ep.continuesFromPrevious === true) {
      merged[start] = { ...ep, isDerivative: true };
    }
  }
  return merged.map((ep, i) => {
    const next = { ...ep, index: i };
    if (typeof next.title === 'string') {
      next.title = next.title.replace(/^片段\s*\d+/, `片段${i + 1}`);
    }
    return next;
  });
}
