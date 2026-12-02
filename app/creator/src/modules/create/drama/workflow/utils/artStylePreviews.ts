/**
 * 画风预览图映射
 * key 对应 backend/src/assets/presets/drama/workflow/agent-types.json 中 artStyles 的 id
 * 图片存放在 app/creator/src/assets/art-styles/ 目录,按 styleId 命名
 *
 * 补图方式:用下载好的画风预览图直接覆盖 assets/art-styles/ 下同名文件即可,
 * 无需改代码(此文件由 /tmp/gen_artstyle_previews_ts.py 依据 agent-types.json 自动生成)
 */
import anime3dDisney from '@/assets/art-styles/anime_3d_disney.png';
import anime3dGuoman from '@/assets/art-styles/anime_3d_guoman.png';
import anime3dPixar from '@/assets/art-styles/anime_3d_pixar.png';
import animeChineseSchoolCel from '@/assets/art-styles/anime_chinese_school_cel.png';
import animeGhibli from '@/assets/art-styles/anime_ghibli.png';
import animeInkWash from '@/assets/art-styles/anime_ink_wash.png';
import animeKyoto from '@/assets/art-styles/anime_kyoto.png';
import animeMadhouse from '@/assets/art-styles/anime_madhouse.png';
import animeMakoto from '@/assets/art-styles/anime_makoto.png';
import animeMappa from '@/assets/art-styles/anime_mappa.png';
import animeToei from '@/assets/art-styles/anime_toei.png';
import animeUfotable from '@/assets/art-styles/anime_ufotable.png';
import animeWebtoon from '@/assets/art-styles/anime_webtoon.png';
import anthroDisney from '@/assets/art-styles/anthro_disney.png';
import anthroOriental from '@/assets/art-styles/anthro_oriental.png';
import brightSaturated from '@/assets/art-styles/bright_saturated.png';
import chiaroscuro from '@/assets/art-styles/chiaroscuro.png';
import cinematic from '@/assets/art-styles/cinematic.png';
import claustrophobic from '@/assets/art-styles/claustrophobic.png';
import cleanFuturism from '@/assets/art-styles/clean_futurism.png';
import desaturated from '@/assets/art-styles/desaturated.png';
import documentary from '@/assets/art-styles/documentary.png';
import dreamy from '@/assets/art-styles/dreamy.png';
import golden from '@/assets/art-styles/golden.png';
import goldenHour from '@/assets/art-styles/golden_hour.png';
import highContrast from '@/assets/art-styles/high_contrast.png';
import historicalEpic from '@/assets/art-styles/historical_epic.png';
import historicalMing from '@/assets/art-styles/historical_ming.png';
import historicalRepublic from '@/assets/art-styles/historical_republic.png';
import historicalSong from '@/assets/art-styles/historical_song.png';
import historicalTang from '@/assets/art-styles/historical_tang.png';
import landscape from '@/assets/art-styles/landscape.png';
import lowKeyLighting from '@/assets/art-styles/low_key_lighting.png';
import naturalismEarth from '@/assets/art-styles/naturalism_earth.png';
import neon from '@/assets/art-styles/neon.png';
import neonCyberpunk from '@/assets/art-styles/neon_cyberpunk.png';
import neonNoir from '@/assets/art-styles/neon_noir.png';
import orientalInk from '@/assets/art-styles/oriental_ink.png';
import periodAccurate from '@/assets/art-styles/period_accurate.png';
import realismHandheld from '@/assets/art-styles/realism_handheld.png';
import realismLongtake from '@/assets/art-styles/realism_longtake.png';
import realismRedemption from '@/assets/art-styles/realism_redemption.png';
import realismUrbanScape from '@/assets/art-styles/realism_urban_scape.png';
import sitcom from '@/assets/art-styles/sitcom.png';
import steampunk from '@/assets/art-styles/steampunk.png';
import venetianBlinds from '@/assets/art-styles/venetian_blinds.png';
import vintage from '@/assets/art-styles/vintage.png';
import vintageLove from '@/assets/art-styles/vintage_love.png';
import vintagePhoto from '@/assets/art-styles/vintage_photo.png';
import warmComedy from '@/assets/art-styles/warm_comedy.png';
import wetStreets from '@/assets/art-styles/wet_streets.png';

export const ART_STYLE_PREVIEWS: Record<string, string> = {
  anime_3d_disney: anime3dDisney,
  anime_3d_guoman: anime3dGuoman,
  anime_3d_pixar: anime3dPixar,
  anime_chinese_school_cel: animeChineseSchoolCel,
  anime_ghibli: animeGhibli,
  anime_ink_wash: animeInkWash,
  anime_kyoto: animeKyoto,
  anime_madhouse: animeMadhouse,
  anime_makoto: animeMakoto,
  anime_mappa: animeMappa,
  anime_toei: animeToei,
  anime_ufotable: animeUfotable,
  anime_webtoon: animeWebtoon,
  anthro_disney: anthroDisney,
  anthro_oriental: anthroOriental,
  bright_saturated: brightSaturated,
  chiaroscuro: chiaroscuro,
  cinematic: cinematic,
  claustrophobic: claustrophobic,
  clean_futurism: cleanFuturism,
  desaturated: desaturated,
  documentary: documentary,
  dreamy: dreamy,
  golden: golden,
  golden_hour: goldenHour,
  high_contrast: highContrast,
  historical_epic: historicalEpic,
  historical_ming: historicalMing,
  historical_republic: historicalRepublic,
  historical_song: historicalSong,
  historical_tang: historicalTang,
  landscape: landscape,
  low_key_lighting: lowKeyLighting,
  naturalism_earth: naturalismEarth,
  neon: neon,
  neon_cyberpunk: neonCyberpunk,
  neon_noir: neonNoir,
  oriental_ink: orientalInk,
  period_accurate: periodAccurate,
  realism_handheld: realismHandheld,
  realism_longtake: realismLongtake,
  realism_redemption: realismRedemption,
  realism_urban_scape: realismUrbanScape,
  sitcom: sitcom,
  steampunk: steampunk,
  venetian_blinds: venetianBlinds,
  vintage: vintage,
  vintage_love: vintageLove,
  vintage_photo: vintagePhoto,
  warm_comedy: warmComedy,
  wet_streets: wetStreets,
};

/** 获取画风预览图,未配置时返回 undefined(按钮保持纯文字,不影响现有功能) */
export function getArtStylePreview(styleId: string): string | undefined {
  return ART_STYLE_PREVIEWS[styleId];
}
