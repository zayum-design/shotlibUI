/**
 * 画风预览图映射
 * key 对应 backend/src/assets/presets/drama/workflow/agent-types.json 中 artStyles 的 id
 * 图片存放在 app/creator/src/assets/art-styles/ 目录,按 styleId 命名
 *
 * 补图方式:用下载好的画风预览图直接覆盖 assets/art-styles/ 下同名文件即可,
 * 无需改代码(anime_ghibli/anime_makoto 等 9 张均已接入映射)
 */
import animeGhibli from '@/assets/art-styles/anime_ghibli.png';
import animeMakoto from '@/assets/art-styles/anime_makoto.png';
import animeKyoto from '@/assets/art-styles/anime_kyoto.png';
import animeTrigger from '@/assets/art-styles/anime_trigger.png';
import animeMappa from '@/assets/art-styles/anime_mappa.png';
import animeUfotable from '@/assets/art-styles/anime_ufotable.png';
import animeChibi from '@/assets/art-styles/anime_chibi.png';
import animeRetro from '@/assets/art-styles/anime_retro.png';
import animeWebtoon from '@/assets/art-styles/anime_webtoon.png';

export const ART_STYLE_PREVIEWS: Record<string, string> = {
  anime_ghibli: animeGhibli,
  anime_makoto: animeMakoto,
  anime_kyoto: animeKyoto,
  anime_trigger: animeTrigger,
  anime_mappa: animeMappa,
  anime_ufotable: animeUfotable,
  anime_chibi: animeChibi,
  anime_retro: animeRetro,
  anime_webtoon: animeWebtoon,
};

/** 获取画风预览图,未配置时返回 undefined(按钮保持纯文字,不影响现有功能) */
export function getArtStylePreview(styleId: string): string | undefined {
  return ART_STYLE_PREVIEWS[styleId];
}
