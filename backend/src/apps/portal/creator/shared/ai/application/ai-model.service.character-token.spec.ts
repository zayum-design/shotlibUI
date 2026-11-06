/**
 * ai-model.service.character-token.spec.ts — replaceCharacterAndSceneMarkers 集成单测
 *
 * 覆盖 2026-11-06 角色令牌契约升级在**后端 enrich 层**的行为：
 * - 老格式输入 → 输出逐字不变（存量兼容回归基线）
 * - 角色令牌 → 还原成老格式（后续解析链单一入口）
 * - 对白 `{…}` 内的角色名/场景名不再被替换（核心修复）
 */
import { AIModelService } from './ai-model.service';

type AnyService = {
  replaceCharacterAndSceneMarkers: (
    text: string,
    characterMap: Map<string, any>,
    sceneMap: Map<string, any>,
  ) => string;
};

// 三个依赖在本方法里都用不到，传 null 避免拉起真实 SDK
const service = new AIModelService(null as any, null as any, null as any) as any as AnyService;

const characterMap = new Map<string, any>([
  ['程晨', { id: 'c1', name: '程晨' }],
  ['林晚', { id: 'c2', name: '林晚' }],
]);
const sceneMap = new Map<string, any>([
  ['林家客厅（深夜暖灯）', { id: 's1', name: '林家客厅（深夜暖灯）' }],
]);

const replace = (text: string) =>
  service.replaceCharacterAndSceneMarkers(text, characterMap, sceneMap);

describe('replaceCharacterAndSceneMarkers', () => {
  it('存量兼容：老格式输入输出逐字不变', () => {
    const input =
      '【角色:程晨】（29岁，【形象照:程晨-常规照】）背抵门板说{你到底想怎样}';
    expect(replace(input)).toBe(
      '【角色:@<role character-id="c1">程晨</role>】（29岁，【形象照:程晨-常规照】）背抵门板说{你到底想怎样}',
    );
  });

  it('角色令牌还原成老格式（带 character-id + 形象照标记）', () => {
    expect(replace('镜头1：@角色:程晨(29岁,程晨-常规照)@背抵门板')).toBe(
      '镜头1：【角色:@<role character-id="c1">程晨</role>】（29岁，【形象照:程晨-常规照】）背抵门板',
    );
  });

  it('令牌里的角色名不会被二次替换成裸标签', () => {
    const out = replace('@角色:程晨(29岁,程晨-常规照)@');
    // 只应有一处 role 标签（令牌还原产生的那一处）
    expect(out.match(/@<role/g) || []).toHaveLength(1);
    expect(out).not.toContain('@角色');
  });

  it('对白里的角色名不再被替换（核心修复）', () => {
    // 对白外的角色名照旧打标签；对白内的角色名保持纯文本
    const out = replace('程晨攥紧拳头说{程晨你到底想怎样}');
    expect(out).toBe(
      '@<role character-id="c1">程晨</role>攥紧拳头说{程晨你到底想怎样}',
    );
  });

  it('对白里的场景名不再被替换', () => {
    const out = replace('林晚说{我们去林家客厅（深夜暖灯）吧}');
    expect(out).toBe(
      '@<role character-id="c2">林晚</role>说{我们去林家客厅（深夜暖灯）吧}',
    );
  });

  it('对白外的角色名照旧打上头像标记（下游解析链不变）', () => {
    const out = replace('程晨攥紧拳头说{你到底想怎样}');
    expect(out).toBe(
      '@<role character-id="c1">程晨</role>攥紧拳头说{你到底想怎样}',
    );
  });

  it('对白里的令牌也生效（对白是保护区）', () => {
    const out = replace('说{@角色:程晨(29岁)@你到底想怎样}');
    expect(out).toContain('{@角色:程晨(29岁)@你到底想怎样}');
    expect(out).not.toContain('character-id');
  });
});
