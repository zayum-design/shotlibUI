/**
 * 复现 + 断言脚本（临时）：「同一片段后续分镜重复挂形象照」。
 *
 * 输入取自生产库（54aa0bd1 动漫版 / 片段2 / 真人版导入后的同款数据）：
 *   shot1 = 【角色:@<role…>张茜茜</role>】（24岁，【形象照:张茜茜-富家女出行照】）
 *   shot2 = 张茜茜@<portrait…>张茜茜-富家女出行照</portrait>的手里已经举着…
 * 期望：shot1 保留「角色头像 + 形象照」；shot2 只保留角色头像标记，形象照被剥掉。
 */
import {
  convertPromptToHtml,
  injectPortraitMarkers,
  createDedupeHtmlMarkers,
} from '@/modules/create/drama/workflow/stores/workflowStore.episode.utils';
import { remapImportedIds } from '@/modules/create/drama/workflow/utils/importIdRemapUtils';

const characters: any[] = [
  {
    id: 'fdf8bb24-ed13-4f12-9829-d593296e8986',
    name: '张茜茜',
    avatarImages: [{ imageUrl: 'https://x/avatar-zqc.png' }],
    fullBodyImages: [
      { name: '张茜茜-富家女出行照', imageUrl: 'https://x/p-zqc-0.png', episodeNumber: 1 },
      { name: '张茜茜-富家女出行照', imageUrl: 'https://x/p-zqc-1.png', episodeNumber: 1 },
      { name: '张茜茜-婚礼礼服照', imageUrl: 'https://x/p-zqc-3.png', episodeNumber: 1 },
    ],
    multiViewImages: [],
  },
  {
    id: '6d0419aa-c7cd-43b1-bc76-5711d43b8ae7',
    name: '李艾艾',
    avatarImages: [{ imageUrl: 'https://x/avatar-lae.png' }],
    fullBodyImages: [
      { name: '李艾艾-孕妇便装照', imageUrl: 'https://x/p-lae-0.png', episodeNumber: 1 },
    ],
    multiViewImages: [],
  },
];
const scenes: any[] = [
  { id: '3b8325cf-83be-432b-acbd-b6de1fbc1da0', name: '商场门口', imageUrls: ['https://x/scene.png'] },
];

const shot1 =
  '镜头1：中近景手持，【场景:#<scene scene-id="3b8325cf-83be-432b-acbd-b6de1fbc1da0">商场门口</scene>】，' +
  '【角色:@<role character-id="6d0419aa-c7cd-43b1-bc76-5711d43b8ae7">李艾艾</role>】（26岁，【形象照:李艾艾-孕妇便装照】）' +
  '被拽着转过身，正对【角色:@<role character-id="fdf8bb24-ed13-4f12-9829-d593296e8986">张茜茜</role>】（24岁，【形象照:张茜茜-富家女出行照】），' +
  '手腕往外挣了一下没挣开';
const shot2 =
  '镜头2：近景固定，张茜茜@<portrait character-id="fdf8bb24-ed13-4f12-9829-d593296e8986" portrait-index="0">张茜茜-富家女出行照</portrait>' +
  '的手里已经举着从黑色小皮包里抽出的红色封皮，眼神从皮包抬到李艾艾@<portrait character-id="6d0419aa-c7cd-43b1-bc76-5711d43b8ae7" portrait-index="0">李艾艾-孕妇便装照</portrait>脸上，' +
  '结束于结婚证稳举在两人之间';

let failed = 0;
function check(label: string, actual: unknown, expected: unknown) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a === e) console.log(`  ✅ ${label}`);
  else {
    failed++;
    console.log(`  ❌ ${label}\n     期望: ${e}\n     实际: ${a}`);
  }
}

// ── 复刻 processGeneratedEpisode 的顺序：inject → convert → dedupe（htmlSeen 跨 shot 共享）
const dedupe = createDedupeHtmlMarkers();
const charsWithPortrait = new Set<string>();
const outs: string[] = [];
let converted1 = '';
let converted2 = '';
for (const [idx, raw] of [shot1, shot2].entries()) {
  const injected = injectPortraitMarkers(raw, characters, 1, charsWithPortrait);
  const converted = convertPromptToHtml(injected, characters, scenes, [], 1);
  if (idx === 0) converted1 = converted;
  else converted2 = converted;
  for (const m of converted.matchAll(/@<portrait\s[^>]*character-id="([^"]+)"/g)) {
    charsWithPortrait.add(m[1]);
  }
  outs.push(dedupe(converted));
}

console.log('— 分镜内形象照去重');
if (process.env.DEBUG_DEDUPE) {
  console.log('shot1 转换后:', converted1);
  console.log('shot2 转换后:', converted2);
  console.log('shot2 去重后:', outs[1]);
}
check(
  'shot1 保留形象照标记',
  (outs[0].match(/@<portrait/g) || []).length,
  2, // 李艾艾 + 张茜茜 各一张
);
check(
  'shot2 形象照被剥掉（0 个）',
  (outs[1].match(/@<portrait/g) || []).length,
  0,
);
check(
  'shot2 角色头像标记保留',
  (outs[1].match(/@<role/g) || []).length,
  2,
);
check(
  'shot2 不残留形象照名文本',
  outs[1].includes('富家女出行照'),
  false,
);

console.log('— 导入重映射：形象照标签的 character-id 也要换新');
const remapped = remapImportedIds(
  { characters: [{ id: 'fdf8bb24-ed13-4f12-9829-d593296e8986', name: '张茜茜' }], scenes: [], props: [] },
  {
    1: {
      episodes: [
        {
          id: 'ep1',
          shots: [
            {
              id: 's1',
              prompt:
                '@<role character-id="fdf8bb24-ed13-4f12-9829-d593296e8986">张茜茜</role>@<portrait character-id="fdf8bb24-ed13-4f12-9829-d593296e8986" portrait-index="0">张茜茜-富家女出行照</portrait>',
            },
          ],
        },
      ],
    },
  },
);
const shotPrompt = remapped.episodesData[1].episodes[0].shots[0].prompt;
const roleId = (shotPrompt.match(/@<role\s+character-id="([^"]+)"/) || [])[1] || '';
const portraitId = (shotPrompt.match(/@<portrait\s+character-id="([^"]+)"/) || [])[1] || '';
check('旧 id 已全部消失', shotPrompt.includes('fdf8bb24'), false);
check('角色标签 id 已换新', roleId !== '' && roleId !== 'fdf8bb24-ed13-4f12-9829-d593296e8986', true);
check('形象照标签 id 已换新', portraitId !== '' && portraitId !== 'fdf8bb24-ed13-4f12-9829-d593296e8986', true);
check('两个标签指向同一个新角色 id', roleId === portraitId, true);

console.log(failed === 0 ? '\n全部通过 ✅' : `\n失败 ${failed} 项 ❌`);
if (failed > 0) process.exit(1);
