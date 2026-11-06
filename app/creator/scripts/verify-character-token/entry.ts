/**
 * 临时验证入口（验证后删除）：跑真实的前端标记解析链，断言 2026-11-06 契约升级的行为。
 * 用法：vite build (lib 模式) → node 输出产物
 */
import {
  convertPromptToHtml,
  injectPortraitMarkers,
  stripPromptToText,
  createDedupeHtmlMarkers,
} from '@/modules/create/drama/workflow/stores/workflowStore.episode.utils';

const characters: any[] = [
  {
    id: 'c1',
    name: '程晨',
    avatarImages: [{ imageUrl: 'https://x/avatar1.png' }],
    fullBodyImages: [
      { name: '程晨-常规照', imageUrl: 'https://x/p1.png', episodeNumber: 1 },
      { name: '程晨-睡衣照', imageUrl: 'https://x/p2.png', episodeNumber: 1 },
    ],
    multiViewImages: [],
  },
  {
    id: 'c2',
    name: '林晚',
    avatarImages: [{ imageUrl: 'https://x/avatar2.png' }],
    fullBodyImages: [
      { name: '林晚-居家毛衣照', imageUrl: 'https://x/p3.png', episodeNumber: 1 },
    ],
    multiViewImages: [],
  },
  {
    id: 'c3',
    name: '周正',
    avatarImages: [{ imageUrl: 'https://x/avatar3.png' }],
    fullBodyImages: [],
    multiViewImages: [{ name: '多视图', imageUrl: 'https://x/mv.png' }],
  },
];

const scenes: any[] = [
  { id: 's1', name: '林家客厅（深夜暖灯）', imageUrls: ['https://x/scene1.png'] },
];

let failed = 0;
function check(label: string, actual: unknown, expected: unknown) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a === e) {
    console.log(`  ✅ ${label}`);
  } else {
    failed++;
    console.log(`  ❌ ${label}\n     期望: ${e}\n     实际: ${a}`);
  }
}

console.log('— 1. 角色令牌 → 老格式还原（单一解析链）');
check(
  '令牌含年龄+形象照',
  convertPromptToHtml('@角色:程晨(29岁,程晨-常规照)@背抵门板', characters, scenes, [], 1),
  '【角色:@<role character-id="c1">程晨</role>】（29岁，@<portrait character-id="c1" portrait-index="0">程晨-常规照</portrait>）背抵门板',
);
check(
  '令牌无形象照',
  convertPromptToHtml('@角色:程晨(29岁)@', characters, scenes, [], 1),
  '【角色:@<role character-id="c1">程晨</role>】（29岁）',
);
check(
  '多视图托底照令牌',
  convertPromptToHtml('@角色:周正(35岁,多视图)@', characters, scenes, [], 1),
  '【角色:@<role character-id="c3">周正</role>】（35岁，@<portrait character-id="c3" portrait-index="0" multi-view="1">多视图</portrait>）',
);
check(
  '角色不在清单 → 降级纯文本',
  convertPromptToHtml('@角色:群众演员(30岁)@', characters, scenes, [], 1),
  '群众演员（30岁）',
);

console.log('— 2. 老格式逐字兼容（存量回归基线）');
// 老格式（LLM 直出，经后端 enrich 前）→ 前端行为与改动前完全一致：【角色:】外壳被 replaceExplicitTags 消化掉
check(
  '老格式输出与改动前一致',
  convertPromptToHtml(
    '【角色:程晨】（29岁，【形象照:程晨-常规照】）背抵门板',
    characters,
    scenes,
    [],
    1,
  ),
  '@<role character-id="c1">程晨</role>（29岁，@<portrait character-id="c1" portrait-index="0">程晨-常规照</portrait>）背抵门板',
);
// 老格式（后端 enrich 后的混合形态）→ 外壳保留；**必须与新令牌形态输出完全一致**
const legacyEnriched = convertPromptToHtml(
  '【角色:@<role character-id="c1">程晨</role>】（29岁，【形象照:程晨-常规照】）背抵门板',
  characters,
  scenes,
  [],
  1,
);
const tokenForm = convertPromptToHtml(
  '@角色:程晨(29岁,程晨-常规照)@背抵门板',
  characters,
  scenes,
  [],
  1,
);
check('新令牌形态 == 后端 enrich 后的老形态（存量与新数据同构）', tokenForm, legacyEnriched);

console.log('— 3. 对白保护（核心修复）');
check(
  '对白内角色名不被替换',
  convertPromptToHtml(
    '程晨攥紧拳头说{程晨你到底想怎样}',
    characters,
    scenes,
    [],
    1,
  ),
  '@<role character-id="c1">程晨</role>攥紧拳头说{程晨你到底想怎样}',
);
check(
  '对白内场景名不被替换',
  convertPromptToHtml('林晚说{我们去林家客厅（深夜暖灯）吧}', characters, scenes, [], 1),
  '@<role character-id="c2">林晚</role>说{我们去林家客厅（深夜暖灯）吧}',
);
check(
  '对白内道具名不被替换',
  convertPromptToHtml('林晚说{那枚黄铜怀表呢}', characters, scenes, [], 1),
  '@<role character-id="c2">林晚</role>说{那枚黄铜怀表呢}',
);

console.log('— 4. 存量脏对白自愈');
check(
  '对白内旧标签被剥回纯文本',
  convertPromptToHtml(
    '林晚说{@<role character-id="c2">林晚</role>你到底想怎样}',
    characters,
    scenes,
    [],
    1,
  ),
  '@<role character-id="c2">林晚</role>说{林晚你到底想怎样}',
);

console.log('— 5. injectPortraitMarkers 识别令牌形态（兜底注入不失灵）');
check(
  '令牌缺形象照时兜底补上',
  injectPortraitMarkers('@角色:程晨(29岁)@', characters, 1),
  '【角色:@<role character-id="c1">程晨</role>】（29岁，【形象照:程晨-常规照】）',
);
check(
  '令牌已带形象照时不重复注入',
  injectPortraitMarkers(
    '@角色:程晨(29岁,程晨-睡衣照)@',
    characters,
    1,
  ),
  '【角色:@<role character-id="c1">程晨</role>】（29岁，【形象照:程晨-睡衣照】）',
);

console.log('— 6. stripPromptToText 剥掉令牌');
check(
  '令牌剥成纯文本（只留角色名）',
  stripPromptToText('@角色:程晨(29岁,程晨-常规照)@'),
  '程晨',
);

console.log('— 7. 同名形象照归属（不同角色同名照不串）');
const sameNameChars: any[] = [
  {
    id: 'ca',
    name: '甲',
    avatarImages: [{ imageUrl: 'https://x/a.png' }],
    fullBodyImages: [{ name: '形象照 1', imageUrl: 'https://x/a1.png' }],
    multiViewImages: [],
  },
  {
    id: 'cb',
    name: '乙',
    avatarImages: [{ imageUrl: 'https://x/b.png' }],
    fullBodyImages: [{ name: '形象照 1', imageUrl: 'https://x/b1.png' }],
    multiViewImages: [],
  },
];
check(
  '乙的令牌只解析到乙的形象照',
  convertPromptToHtml('@角色:乙(20岁,形象照 1)@', sameNameChars, [], [], 1),
  '【角色:@<role character-id="cb">乙</role>】（20岁，@<portrait character-id="cb" portrait-index="0">形象照 1</portrait>）',
);

console.log('— 8. 片段内去重（后续镜头保留头像标记、剥掉形象照）');
const dedupe = createDedupeHtmlMarkers();
const shot1 = dedupe(
  '【角色:@<role character-id="c1">程晨</role>】（29岁，@<portrait character-id="c1" portrait-index="0">程晨-常规照</portrait>）背抵门板',
);
const shot2 = dedupe('@<role character-id="c1">程晨</role>抬头');
const shot3 = dedupe(
  '【角色:@<role character-id="c1">程晨</role>】（29岁，@<portrait character-id="c1" portrait-index="0">程晨-常规照</portrait>）又低头',
);
check('首镜：完整形态（头像+括号注释+形象照）', shot1.includes('@<portrait') && shot1.includes('（29岁'), true);
check('后续镜：保留头像标记', shot2, '@<role character-id="c1">程晨</role>抬头');
check('后续镜：形象照不重复', shot3.includes('@<portrait'), false);
check('后续镜：括号注释已剥除', shot3.includes('（29岁'), false);

console.log('— 9. 去重不影响场景（场景后续仍降级纯名）');
const d2 = createDedupeHtmlMarkers();
const sc1 = d2('#<scene scene-id="s1">林家客厅（深夜暖灯）</scene>');
const sc2 = d2('#<scene scene-id="s1">林家客厅（深夜暖灯）</scene>');
check('场景首次保留标签', sc1.includes('#<scene'), true);
check('场景后续降级纯名', sc2, '林家客厅（深夜暖灯）');

console.log(failed === 0 ? '\n全部通过 ✅' : `\n失败 ${failed} 项 ❌`);
if (failed > 0) process.exit(1);
