/**
 * json-repair.utils 的截断统计(stats 出参)单元测试
 *
 * 覆盖:丢弃性截断置位(部分结构告警的数据来源) / 无损修复不置位(防误标正常输出) /
 * 不传 stats 行为不变(存量调用方零回归)。
 */
import {
  tryRepairIncompleteJson,
  JsonRepairStats,
} from './json-repair.utils';

const freshStats = (): JsonRepairStats => ({ truncated: false, strategy: '' });

describe('tryRepairIncompleteJson 截断统计', () => {
  it('半截数组(截在冒号后):truncated=true,丢弃残缺元素保留完整元素', () => {
    const stats = freshStats();
    const repaired = tryRepairIncompleteJson(
      '{"episodes":[{"a":1},{"b":2},{"title":',
      stats,
    );
    expect(repaired).not.toBeNull();
    expect(() => JSON.parse(repaired!)).not.toThrow();
    // 贪婪正则裁掉 '},{"title":' 残尾（json-tail-drop），2 个完整元素全保留
    expect(JSON.parse(repaired!).episodes).toHaveLength(2);
    expect(stats.truncated).toBe(true);
    expect(stats.strategy).toBe('json-tail-drop');
  });

  it('半截数组(截在键名中):truncated=true,残尾被裁保留完整元素', () => {
    const stats = freshStats();
    const repaired = tryRepairIncompleteJson(
      '{"episodes":[{"id":1},{"id":2},{"des',
      stats,
    );
    expect(repaired).not.toBeNull();
    expect(() => JSON.parse(repaired!)).not.toThrow();
    expect(JSON.parse(repaired!).episodes).toHaveLength(2);
    expect(stats.truncated).toBe(true);
  });

  it('仅尾逗号:修复介入但无内容丢弃,truncated=false', () => {
    const stats = freshStats();
    const repaired = tryRepairIncompleteJson(
      '{"episodes":[{"id":1},]}',
      stats,
    );
    expect(repaired).not.toBeNull();
    expect(JSON.parse(repaired!).episodes).toHaveLength(1);
    expect(stats.truncated).toBe(false);
  });

  it('缺外层闭合(直接补括号即可):无损修复,truncated=false', () => {
    const stats = freshStats();
    const repaired = tryRepairIncompleteJson(
      '{"episodes":[{"id":1}]',
      stats,
    );
    expect(repaired).not.toBeNull();
    expect(JSON.parse(repaired!).episodes).toHaveLength(1);
    expect(stats.truncated).toBe(false);
  });

  it('不传 stats:返回值与传入时一致(行为零变化)', () => {
    const broken = '{"episodes":[{"id":1},{"id":2},{"des';
    const withStats = tryRepairIncompleteJson(broken, freshStats());
    const withoutStats = tryRepairIncompleteJson(broken);
    expect(withoutStats).toBe(withStats);
  });

  it('完整 JSON:原样解析,truncated=false', () => {
    const stats = freshStats();
    const good = '{"episodes":[{"id":1,"title":"a"}]}';
    const repaired = tryRepairIncompleteJson(good, stats);
    expect(repaired).not.toBeNull();
    expect(stats.truncated).toBe(false);
  });
});
