/**
 * pilot 片段提示词标记归一化
 *
 * pilot 后端模板产物含 creator VisualPromptEditor 原生标记集之外的形态，
 * 渲染前统一归一化为 creator 原生形态（RichText 层只维护一份解析规则）：
 * 1. 去掉标签前的「实体:」前缀（如 `角色:@<role …>名</role>` → `@<role …>名</role>`）
 * 2. 全局清理 `:undefined` 模板残迹（属性缺失/引用损坏产物）
 * 3. 裸标记 `角色:名` / `形象照:名` / `场景:名` / `道具:名` → `【实体:名】`（creator 原生方括号形态）
 */

/** 去掉「实体:」标签前缀（仅当其后直接跟标签起始符 [@#]<） */
function unwrapTagPrefixes(prompt: string): string {
  return prompt.replace(/(?:角色|形象照|场景|道具):(?=[@#]<)/g, '')
}

/** 裸标记 → 【实体:名】；负向回顾断言排除已是【】包裹的形态 */
function wrapBareMarkers(prompt: string): string {
  return prompt.replace(
    /(?<!【)(角色|形象照|场景|道具):([^\s，。；：、（）()【】<>]+)/g,
    (_m, entity: string, name: string) => `【${entity}:${name}】`,
  )
}

/** 归一化入口：pilot 模板提示词 → creator VisualPromptEditor 可渲染形态 */
export function normalizePromptMarkers(prompt: string): string {
  if (!prompt) return ''
  let out = unwrapTagPrefixes(prompt)
  out = out.replace(/:undefined/g, '')
  out = wrapBareMarkers(out)
  return out
}
