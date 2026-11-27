/**
 * data.ts — 角色数据聚合导出
 *
 * 仅做重新导出以保持向后兼容；新代码建议直接从 characterData 导入。
 * 场景相关数据（属性向导选项 / 预制提示词）已迁至后端
 * backend/src/assets/presets/drama/instant/scene-presets.json，
 * 通过 /api/creator/scene-preset 接口读取。
 */
export {
  CHARACTER_STEP_OPTIONS,
  PERSONALITY_BY_GENDER_AGE,
  APPEARANCE_BY_GENDER_AGE,
  OCCUPATION_BY_GENDER_AGE,
  PRESET_CHARACTER_NAMES,
} from './characterData';
