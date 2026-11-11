/**
 * prompt-loader.examples.spec.ts — 提示词内 JSON 范文的自洽性守卫
 *
 * 背景（2026-11-08 复审发现）：提示词里的 JSON 范文是模型最强的模仿信号，
 * 范文一旦违反基座自己的规则，模型就会照抄违规写法（实测发现过：秒数全等长、
 * 无对白镜超 3 秒、结束帧纯动作无表情、台词占比掉到 55%）。
 *
 * 本 spec 用代码把基座的硬规则跑在**每一段范文**上：
 * - 秒数差异化（最长与最短 ≥ 1.5 秒）
 * - 单 shot 3-10 秒；episode 总时长 ≤ 15 秒
 * - 无对白 shot ≤ 3 秒（且不连续超过 2 个）
 * - 对白时长硬匹配（字数 ÷ 2.5 + 1 ≤ duration）
 * - 台词占比 ≥ 0.7（drama 模式阈值）
 * - 结束帧必须带表情/情绪落点（禁止纯动作收尾）
 * - dialogue 字段与 prompt 内 {} 文字逐字一致，且有对白必填 dialogue
 */

import * as path from 'path';
import * as fs from 'fs';

const SRC_ROOT = path.resolve(__dirname, '../../../../../../../assets/prompts/drama');

/** 微表情部位关键词（与基座「微表情工程」的部位库一致） */
const EXPR_PARTS = [
  '眉', '眼', '瞳孔', '嘴', '唇', '喉结', '下颌', '颊', '额', '泪', '睫毛', '鼻翼',
];

/** 从 prompt 抽出所有 {对白} 内容 */
function extractDialogues(prompt: string): string[] {
  const out: string[] = [];
  const re = /\{([^{}]*)\}/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(prompt)) !== null) {
    // 排除标记类 {xxx}（模板里只有对白用单花括号）
    out.push(m[1]);
  }
  return out;
}

function jsonBlocks(md: string): any[] {
  const blocks: any[] = [];
  const re = /```json\n([\s\S]*?)```/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(md)) !== null) {
    blocks.push(JSON.parse(m[1]));
  }
  return blocks;
}

describe('提示词内 JSON 范文自洽性（范文即示范，示范必须合规）', () => {
  const md = fs.readFileSync(
    path.join(SRC_ROOT, 'workflow/EPISODE_GENERATION.md'),
    'utf-8',
  );
  const episodes = jsonBlocks(md).flatMap((b) => b.episodes || []);

  it('至少存在 3 段范文（完整范文 / JSON 输出示例 / 非可见说话者范例）', () => {
    expect(episodes.length).toBeGreaterThanOrEqual(3);
  });

  describe.each(episodes.map((ep) => [ep.title, ep] as const))(
    '范文：%s',
    (_title, ep) => {
      const shots = ep.shots || [];
      const durs = shots.map((s: any) => s.duration);
      const total = durs.reduce((a: number, b: number) => a + b, 0);
      const dlgTotal = shots
        .filter((s: any) => s.dialogue)
        .reduce((a: number, s: any) => a + s.duration, 0);

      it('单 shot 时长在 3-10 秒之间', () => {
        for (const s of shots) {
          expect(s.duration).toBeGreaterThanOrEqual(3);
          expect(s.duration).toBeLessThanOrEqual(10);
        }
      });

      it('episode 总时长 ≤ 15 秒', () => {
        expect(total).toBeLessThanOrEqual(15);
      });

      it('秒数差异化：最长与最短至少差 1.5 秒（禁止全等长）', () => {
        expect(Math.max(...durs) - Math.min(...durs)).toBeGreaterThanOrEqual(1.5);
      });

      it('无对白 shot ≤ 3 秒，且不连续出现 2 个以上', () => {
        let consecutive = 0;
        for (const s of shots) {
          if (!s.dialogue) {
            consecutive += 1;
            expect(s.duration).toBeLessThanOrEqual(3);
            expect(consecutive).toBeLessThanOrEqual(2);
          } else {
            consecutive = 0;
          }
        }
      });

      it('对白时长硬匹配：字数 ÷ 2.5 + 1 ≤ duration', () => {
        for (const s of shots) {
          const n = (s.dialogue || '').length;
          if (n > 0) {
            expect(s.duration).toBeGreaterThanOrEqual(n / 2.5 + 1);
          }
        }
      });

      it('台词占比 ≥ 0.7（drama 模式阈值）', () => {
        if (dlgTotal > 0) {
          expect(dlgTotal / total).toBeGreaterThanOrEqual(0.7);
        }
      });

      it('有对白必填 dialogue 字段，且与 prompt 内 {} 文字逐字一致', () => {
        for (const s of shots) {
          const inPrompt = extractDialogues(s.prompt);
          if (inPrompt.length > 0) {
            expect(s.dialogue).toBeTruthy();
            expect(inPrompt).toContain(s.dialogue);
          }
        }
      });

      it('结束帧必须带表情/情绪落点（禁止纯动作收尾）', () => {
        for (const s of shots) {
          if (s.prompt.includes('结束于')) {
            const after = s.prompt.slice(s.prompt.indexOf('结束于'));
            const hasExpr = EXPR_PARTS.some((k) => after.includes(k));
            expect(hasExpr).toBe(true);
          }
        }
      });

      it('画面描述部分（{对白} 之外）零人称代词（V12 红线）', () => {
        const PRON = ['她','他','它','我','你','咱','他们','她们','咱们','此人','对方','那人','这人','人家','自己'];
        const outside = (txt: string) => txt.replace(/\{[^{}]*\}/g, '');
        for (const s of shots) {
          const desc = outside(s.prompt || '');
          const hits = PRON.filter((k) => desc.includes(k));
          expect(hits).toEqual([]);
        }
        for (const k of ['firstFramePrompt', 'lastFramePrompt']) {
          const desc = outside(ep[k] || '');
          const hits = PRON.filter((x) => desc.includes(x));
          expect(hits).toEqual([]);
        }
      });

      it('每个 shot 的 prompt 以「镜头N：」开头且序号连续', () => {
        shots.forEach((s: any, i: number) => {
          expect(s.prompt.startsWith(`镜头${i + 1}：`)).toBe(true);
        });
      });
    },
  );

  it('非可见说话者范例：演示「声源 + 声学质感 + 听者反应 + 设备可见」四件套', () => {
    const ex = episodes.find((e) => e.title.includes('一通没接完的电话'));
    expect(ex).toBeTruthy();
    const all = JSON.stringify(ex);
    // 声源标记 + 声学质感
    expect(all).toContain('手机里传来');
    expect(all).toContain('带着电流杂音');
    // 听者反应（从声音中段开始）
    expect(all).toContain('听到「已经知道了」四个字时');
    // 声源设备画面可见
    expect(all).toContain('手机贴在左耳');
    // 旁白示范 + 画面锚定
    expect(all).toContain('画外音从很远的地方飘来');
    expect(all).toContain('蒙着灰的旧相框');
  });
});
