/**
 * 提示词 token 级 diff（LCS）：AI 改写弹窗与「融入画风」弹窗共用的差异高亮（单一真源）。
 * 2026-11-27 从 PromptAiRewrite.tsx 抽出，逻辑零改动。
 */

/** 按常见分隔符切 token 并保留分隔符（提示词多为单行长文本，行级 diff 无意义） */
export function tokenizePrompt(text: string): string[] {
  return text
    .split(/([，,、；;：:.！!？?"""''「」『』（）()\n\r\t ]+)/)
    .filter((t) => t.length > 0);
}

export interface DiffToken {
  t: string;
  type: 'same' | 'del' | 'add';
}

/**
 * token 级 LCS 对比（与 scriptDiffUtils 的行级 diff 同思路，粒度改为 token）。
 * 返回旧文列（same/del）与新文列（same/add）两个渲染序列；
 * 规模超阈值时降级为「整段删 + 整段增」。
 */
export function diffPromptTokens(a: string, b: string): { oldCol: DiffToken[]; newCol: DiffToken[] } {
  const ta = tokenizePrompt(a);
  const tb = tokenizePrompt(b);
  const n = ta.length;
  const m = tb.length;
  if (n * m > 4_000_000) {
    return {
      oldCol: ta.map((t) => ({ t, type: 'del' as const })),
      newCol: tb.map((t) => ({ t, type: 'add' as const })),
    };
  }
  const width = m + 1;
  const dp = new Uint32Array((n + 1) * (m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i * width + j] =
        ta[i] === tb[j]
          ? dp[(i + 1) * width + (j + 1)] + 1
          : Math.max(dp[(i + 1) * width + j], dp[(i + 1) * width + (j + 1)]);
    }
  }
  const oldCol: DiffToken[] = [];
  const newCol: DiffToken[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (ta[i] === tb[j]) {
      oldCol.push({ t: ta[i], type: 'same' });
      newCol.push({ t: tb[j], type: 'same' });
      i++;
      j++;
    } else if (dp[(i + 1) * width + j] >= dp[(i + 1) * width + (j + 1)]) {
      oldCol.push({ t: ta[i], type: 'del' });
      i++;
    } else {
      newCol.push({ t: tb[j], type: 'add' });
      j++;
    }
  }
  while (i < n) oldCol.push({ t: ta[i++], type: 'del' });
  while (j < m) newCol.push({ t: tb[j++], type: 'add' });
  return { oldCol, newCol };
}
