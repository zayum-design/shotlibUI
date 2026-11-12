import {
  SHOT_TYPES,
  CAMERA_MOVEMENTS,
  CAMERA_ANGLES,
  LIGHTING_TYPES,
  MOOD_TYPES,
} from '@/shared/types/index';
import type { VideoPromptFormatterContext } from '../video-prompt-factory';
import { stripSubjectDetails } from '../../utils/subjectManifest';

/**
 * 火山引擎(Seedance)视频提示词格式化器
 *
 * 只负责**正文时间线**形态（Seedance 2.0/2.5 只响应镜头序号、不响应时间戳）：
 *   「【分镜时间线】镜头N：画面描述」
 *
 * 主体描述(角色锁定行/场景行/道具行)与参考图绑定由公共层统一渲染成**前置提示词**，
 * 在正文之前拼上 —— 与兜底路径(minimaxi/aliyun/comfyui)结构一致，
 * 也符合《Seedance 2.0/2.5 提示词指南》「多主体逐一列清映射关系，人数多时用清单罗列」的要求。
 */
export function formatVolcengineVideoPrompt(ctx: VideoPromptFormatterContext): string {
  const {
    shots,
    scenes,
    shotFirstFrameMap,
  } = ctx;

  const timelineLines: string[] = [];
  timelineLines.push('【分镜时间线】');

  for (let i = 0; i < shots.length; i++) {
    const shot = shots[i];

    // 分镜正文里只保留主体名：先剥离「年龄/形象照」这类身份信息（只删身份信息，
    // 括号里的表演提示保留），再把标签换成纯名字。
    // 装束与发型的参考图绑定由前置提示词承载，正文不再内联 [图N]。
    let simplifiedPrompt = stripSubjectDetails(shot.prompt || '').replace(/^镜头\s*\d+\s*[:：]\s*/, '');
    simplifiedPrompt = simplifiedPrompt
      // 衍生场景标签（视频尾帧参照）：整标签含内文「首帧使用片段N视频尾帧参照图片1」一并移除——
      // 尾帧图不再作为参考图提交（视频1 的末帧即本片段首帧），保留文字会造成无效图号引用
      .replace(/[#@]<scene\s+scene-id="([^"]+)"[^>]*>[^<]*<\/scene>/g, (m, sceneId: string) =>
        scenes.find((s) => s.id === sceneId)?.isDerived ? '' : m)
      .replace(/@<role(?:\s+[^>]*)?>([^<]*)<\/role>/g, '$1')
      .replace(/[#@]<scene(?:\s+[^>]*)?>([^<]*)<\/scene>/g, '$1')
      // 残留的形象照标签整段删除(含照名):照名留在正文会被模型当成画面元素
      .replace(/@<portrait\s+[^>]*character-id="[^"]*"[^>]*portrait-index="\d+"[^>]*>[^<]*(?:<img[^>]*>)?<\/portrait>/g, '')
      .replace(/!<ref(?:\s+[^>]*)?>([^<]*)<\/ref>/g, '$1')
      .replace(/<img[^>]*>/g, '')
      .replace(/<\/?[a-z][^>]*>/gi, '')
      .replace(/\[ref:\w+:\d+\]/g, '')
      // 中文方括号包装残留:混合形态标记(【角色:@<role …>名</role>】)替换掉内层标签后
      // 只剩包装文字,必须解包,否则正文里会出现「【角色:李艾艾】」这种噪声
      .replace(/【(?:角色|场景|道具):([^】]*)】/g, '$1')
      .replace(/\s+/g, ' ')
      .trim();

    const parts: string[] = [];
    if (simplifiedPrompt) {
      // prompt 非空时以 prompt 为准：分镜系统提示词已强制内含景别/运镜/角度/灯光/氛围
      // 6 类镜头参数文字，再拼接结构化字段会重复冗长（Seedance 指南：冗余易致模型理解混乱）
      parts.push(simplifiedPrompt);
    } else {
      // prompt 为空（旧数据/手动清空）时用结构化字段兜底，保证镜头控制不丢失
      const shotTypeInfo = SHOT_TYPES.find((s) => s.id === shot.shotType);
      if (shotTypeInfo) parts.push(shotTypeInfo.name);

      if (shot.cameraMovements?.length > 0) {
        const movements = shot.cameraMovements
          .map((m) => {
            const info = CAMERA_MOVEMENTS.find((c) => c.id === m);
            return info ? info.name : m;
          })
          .join('、');
        parts.push(movements + '运镜');
      }

      const angleInfo = CAMERA_ANGLES.find((a) => a.id === shot.cameraAngle);
      if (angleInfo) parts.push(angleInfo.name + '视角');

      const lightingInfo = LIGHTING_TYPES.find((l) => l.id === shot.lighting);
      if (lightingInfo) parts.push(lightingInfo.name + '光线');

      const moodInfo = MOOD_TYPES.find((m) => m.id === shot.mood);
      if (moodInfo) parts.push(moodInfo.name + '氛围');
    }

    // 普通分镜（shot.referenceImageUrl 勾选了"作为分镜首帧图"）：动态插入「文字首帧为图片x」。
    // 衍生片段的尾帧图已不作为参考图提交（视频1 末帧即首帧，重复引导已移除），衍生场景标签及其内文在上方已整段移除
    const firstFrameNum = shotFirstFrameMap?.get(i);
    if (firstFrameNum) {
      parts.unshift(`文字首帧为图片${firstFrameNum}`);
    }

    timelineLines.push(`镜头${i + 1}：${parts.join('，')}`);
  }

  return timelineLines.join('\n');
}
