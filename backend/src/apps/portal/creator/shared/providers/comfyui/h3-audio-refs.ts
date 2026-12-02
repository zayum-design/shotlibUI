/**
 * MiniMax H3 参考音频(ref_audios)纯函数(厂商层,adapter 与 IR 共用)
 *
 * 官方 MiniMaxH3ReferenceToVideo 节点有 ref_audios.ref_audio_0..2 三个独立 AUDIO 输入,
 * 提示词用 <Audio N> 寻址(N 按连接顺序,1 起)。前端统一产出 [音频N] 标记,
 * 提交前必须转换成官方标签,否则模型无法把音频素材与文本描述对应。
 */

/** 官方上限:3 段独立参考音频(官方模板 ref_audio_0..2) */
export const H3_MAX_REF_AUDIOS = 3;

/**
 * 提示词音频标记归一化。
 *
 * - `[音频N]` → `<Audio N>`(幂等:已有 `<Audio N>` 保持不动);
 * - keptOriginalIndices 为「取料成功的音频在原数组中的下标(0 起)」:
 *   取料失败项对应的 `<Audio N>` 删除,存活项按最终连接顺序重编号,
 *   避免提示词引用到不存在的槽位(悬空引用)或指向错误的音频。
 *   不传 = 全部保留(仅做标签转换)。
 */
export function normalizeAudioReferenceTags(
  prompt: string,
  keptOriginalIndices?: readonly number[],
): string {
  let out = (prompt || '').replace(
    /\[音频(\d+)\]/g,
    (_m, n: string) => `<Audio ${Number(n)}>`,
  );
  if (!keptOriginalIndices) return out;
  const indexMap = new Map<number, number>();
  keptOriginalIndices.forEach((orig, i) => indexMap.set(orig + 1, i + 1));
  return out.replace(/<Audio (\d+)>/g, (_m, n: string) => {
    const to = indexMap.get(Number(n));
    return to === undefined ? '' : `<Audio ${to}>`;
  });
}

/**
 * 从 URL 取上传文件名用的音频扩展名(只看 pathname,忽略签名 query)。
 * 未识别的扩展名回退 .mp3(TTS 预览音频即 mp3,也是最常见的参考音频格式)。
 */
export function audioExtensionFromUrl(url: string): string {
  try {
    const pathname = new URL(url).pathname;
    const m = pathname.match(/\.(mp3|wav|flac|ogg|m4a|aac)$/i);
    return m ? `.${m[1].toLowerCase()}` : '.mp3';
  } catch {
    return '.mp3';
  }
}
