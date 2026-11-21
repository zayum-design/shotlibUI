/**
 * 头像候选下标映射的纯函数验证（2026-11-16）
 *
 * 运行：node --experimental-strip-types --experimental-detect-module --no-warnings \
 *         tests/avatar-candidates/check-avatar-candidates.ts
 *
 * 为什么要有这个测试：
 * 渲染下标（过滤掉无 URL 的候选）与存储下标（原数组 avatarImages）是两套，
 * 混用会**选错图**——而这条链路的下游（多视图/形象照/agent 读回）全靠 currentAvatarIndex。
 */
import {
  buildAvatarIndexMap,
  resolveAvatarRealIndex,
  getSelectedAvatarUrl,
} from '../../app/creator/src/modules/create/drama/pilot/utils/avatarCandidates.ts';

let passed = 0;
let failed = 0;

function ok(name: string, cond: boolean, extra?: unknown) {
  if (cond) {
    passed++;
    console.log(`  ✓ ${name}`);
  } else {
    failed++;
    console.error(`  ✗ ${name}`, extra !== undefined ? JSON.stringify(extra) : '');
  }
}

console.log('\n[1] buildAvatarIndexMap（渲染下标 → 原数组下标）');
{
  const map = buildAvatarIndexMap([
    { imageUrl: 'a' },
    { imageUrl: undefined },
    { imageUrl: 'b' },
  ]);
  ok('长度 = 有 URL 的候选数', map.length === 2, map);
  ok('第 0 个渲染项 → 原下标 0', map[0] === 0, map);
  ok('第 1 个渲染项 → 原下标 2（跳过无 URL 的第 1 项）', map[1] === 2, map);
}
{
  const map = buildAvatarIndexMap([]);
  ok('空数组 → 空映射', map.length === 0);
  const map2 = buildAvatarIndexMap(null);
  ok('null → 空映射', map2.length === 0);
  const map3 = buildAvatarIndexMap(undefined);
  ok('undefined → 空映射', map3.length === 0);
}
{
  // 全部无 URL：不该有任何可选项
  const map = buildAvatarIndexMap([{ imageUrl: '' }, { imageUrl: undefined }]);
  ok('全部无 URL → 空映射（不可选）', map.length === 0, map);
}

console.log('\n[2] resolveAvatarRealIndex');
{
  const map = buildAvatarIndexMap([
    { imageUrl: 'a' },
    { imageUrl: undefined },
    { imageUrl: 'b' },
  ]);
  ok('正常渲染下标 0 → 0', resolveAvatarRealIndex(map, 0) === 0);
  ok('正常渲染下标 1 → 2', resolveAvatarRealIndex(map, 1) === 2);
  ok('越界渲染下标 → undefined（不兜底成 0）', resolveAvatarRealIndex(map, 5) === undefined);
  ok('负数渲染下标 → undefined', resolveAvatarRealIndex(map, -1) === undefined);
  ok('空映射 + 合法下标 → undefined', resolveAvatarRealIndex([], 0) === undefined);
}

console.log('\n[3] getSelectedAvatarUrl（原数组下标语义）');
{
  const list = [
    { imageUrl: 'a' },
    { imageUrl: undefined },
    { imageUrl: 'b' },
  ];
  ok('下标 0 → 第一张', getSelectedAvatarUrl(list, 0) === 'a');
  ok('下标 2 → 第三张', getSelectedAvatarUrl(list, 2) === 'b');
  ok('下标指向无 URL 条目 → 空串（不是别的图）', getSelectedAvatarUrl(list, 1) === '');
  ok('下标越界 → 空串', getSelectedAvatarUrl(list, 9) === '');
  ok('下标缺省 → 取第 0 张', getSelectedAvatarUrl(list) === 'a');
  ok('空列表 → 空串', getSelectedAvatarUrl([]) === '');
  ok('null → 空串', getSelectedAvatarUrl(null) === '');
}

console.log('\n[4] 端到端一致性（映射 + 选中项对齐）');
{
  // 渲染顺序 a(原0) b(原2)；用户在第 2 个渲染项点选 ⇒ 应落到原下标 2 ⇒ URL = b
  const list = [{ imageUrl: 'a' }, { imageUrl: undefined }, { imageUrl: 'b' }];
  const map = buildAvatarIndexMap(list);
  const real = resolveAvatarRealIndex(map, 1);
  ok('渲染第 2 项 → 原下标 2', real === 2);
  ok('按原下标取 URL = b（选中的是用户点的那张）', getSelectedAvatarUrl(list, real) === 'b');
}

console.log(`\n结果: ${passed} 通过 / ${failed} 失败`);
if (failed > 0) process.exit(1);
