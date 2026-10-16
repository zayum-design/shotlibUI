/**
 * 文本标记包装器（公共工具）。
 *
 * 参照 drama AIModelService.replaceCharacterAndSceneMarkers，把 LLM 输出里的裸角色名/场景名
 * 包装成结构化标签（`@<role character-id="...">` / `#<scene scene-id="...">`），同时保护
 * `【...】` 中文标记（如 `【形象照:名称】`）原样保留，交由前端按名称匹配到具体图片。
 *
 * 用于 mv2 analyzeLyrics 等"LLM 输出含【形象照:】等中文标记 + 裸角色/场景名"的场景：
 * 后端只把裸名包装为带 ID 的标签（持久化 ID，避免重命名/重新生成后图片丢失），
 * 形象照引用以名称形式保留在 `【形象照:】` 内，由前端 portraitMap 解析。
 */

export interface MarkerEntity {
  id: string;
  name: string;
}

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * 把文本里的裸角色名/场景名包装为结构化标签，保护 `【...】` 标记不被破坏。
 *
 * @param text LLM 输出文本
 * @param characters 角色/歌手列表（{id,name}），按 name 长度降序匹配避免短名命中长名
 * @param scenes 场景列表（{id,name}）
 * @returns 包装后的文本：裸名 → 标签，`【...】` 原样保留
 */
export function replaceCharacterAndSceneMarkers(
  text: string,
  characters: MarkerEntity[],
  scenes: MarkerEntity[],
): string {
  if (!text) return text;
  let result = text;

  // 1. 保护 【...】 标记（场景/角色/形象照），避免其中的名字被误替换
  const protectedBrackets: { placeholder: string; content: string }[] = [];
  let bracketIdx = 0;
  result = result.replace(/【[^】]*】/g, (match) => {
    const placeholder = `__BRACKET_${bracketIdx++}__`;
    protectedBrackets.push({ placeholder, content: match });
    return placeholder;
  });

  // 2. 按名称长度降序排序，避免短名匹配到长名的一部分
  const sortedChars = [...characters]
    .filter((c) => c.id && c.name)
    .sort((a, b) => b.name.length - a.name.length);
  const sortedScenes = [...scenes]
    .filter((s) => s.id && s.name)
    .sort((a, b) => b.name.length - a.name.length);

  // 占位符：替换后立即占位，避免同一名字被重复包装（防止嵌套标签）
  const placeholders: { placeholder: string; content: string }[] = [];
  let phIdx = 0;

  // 3. 包装裸角色名 → @<role character-id="id">name</role>
  //    lookahead 排除已在 @<role>...</role> 内的同名（LLM 可能已输出标签）
  for (const char of sortedChars) {
    const marker = `@<role character-id="${char.id}">${char.name}</role>`;
    const escaped = escapeRegExp(char.name);
    const regex = new RegExp(`(?<!<role[^>]*>)${escaped}(?![^<]*</role>)`, 'g');
    result = result.replace(regex, () => {
      const ph = ` ROLE_${phIdx++} `;
      placeholders.push({ placeholder: ph, content: marker });
      return ph;
    });
  }

  // 4. 包装裸场景名 → #<scene scene-id="id">name</scene>
  for (const scene of sortedScenes) {
    const marker = `#<scene scene-id="${scene.id}">${scene.name}</scene>`;
    const escaped = escapeRegExp(scene.name);
    const regex = new RegExp(
      `(?<!<scene[^>]*)(?<!<role[^>]*>)${escaped}(?![^<]*</scene>)(?![^<]*</role>)`,
      'g',
    );
    result = result.replace(regex, () => {
      const ph = ` SCENE_${phIdx++} `;
      placeholders.push({ placeholder: ph, content: marker });
      return ph;
    });
  }

  // 5. 恢复 【...】 标记
  for (const { placeholder, content } of protectedBrackets) {
    result = result.replace(placeholder, () => content);
  }
  // 6. 恢复占位符为实际标签（函数形式避免 $ 被当作替换模式）
  for (const { placeholder, content } of placeholders) {
    result = result.replace(placeholder, () => content);
  }

  return result;
}
