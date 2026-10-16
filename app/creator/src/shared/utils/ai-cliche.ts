/**
 * AI 腔套话词表与扫描工具
 *
 * 与后端 DIRECTING_CORE.md「AI 腔套话黑名单」保持一致，
 * 用于前端在编辑提示词时实时标黄提示（不阻断提交）。
 */

/** 高频 AI 腔套话/空泛词（出现即提示，建议改为可见的动作/道具/声音载体） */
export const AI_CLICHE_WORDS: string[] = [
  // 中文套话句式
  '命运的齿轮',
  '时间仿佛静止',
  '殊不知',
  '空气突然安静',
  '嘴角勾起一抹',
  '意味深长',
  '心脏漏跳',
  '血液凝固',
  '风暴正在酝酿',
  '暗流涌动',
  '仿佛整个世界',
  '不易察觉',
  '闪过一丝',
  '时光倒回',
  '故事还要从头',
  // 空泛风格词（应拆解为具体镜头+光影+色调）
  '电影感',
  '高级感',
  '氛围感',
  '大片感',
  // 抽象情绪副词（应翻译为可见身体细节）
  '气场全开',
  '神色复杂',
  '气势逼人',
  '瞳孔地震',
  // 英文图像模型迁移词（视频模型无效）
  'cinematic',
  'masterpiece',
  '8K',
  'stunning',
  'epic',
];

/**
 * 扫描文本中命中的 AI 腔词，返回去重后的命中列表（保持词表顺序）。
 */
export function findAiCliches(text: string): string[] {
  if (!text) return [];
  const lower = text.toLowerCase();
  return AI_CLICHE_WORDS.filter((word) =>
    lower.includes(word.toLowerCase()),
  );
}
