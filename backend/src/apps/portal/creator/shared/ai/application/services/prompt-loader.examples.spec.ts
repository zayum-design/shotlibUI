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
 * - 对白时长硬匹配（字数 ÷ 语速 + 1 ≤ duration，语速口径见《导演核心协议》「对白容量口径」）
 * - 台词占比 ≥ 0.7（drama 模式阈值）
 * - 结束帧必须带表情/情绪落点（禁止纯动作收尾）
 * - dialogue 字段与 prompt 内 {} 文字逐字一致，且有对白必填 dialogue
 */

import * as path from 'path';
import * as fs from 'fs';
import { composePromptFromBeats } from '../../utils/beat-prompt.util';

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

      /**
       * 范文里的分镜正文有两条来源（2026-11-12 起契约改为机位段数组）：
       * - 新契约：shot.beats → 后端合成正文（composePromptFromBeats，与 enrich 同函数）
       * - 旧契约：shot.prompt 直接就是正文
       * 这里统一算出「最终正文」，下面的所有断言都按最终正文校验——
       * 口径与真实提交给视频模型的文本一致。
       */
      const finalPrompts = shots.map((s: any, i: number) =>
        s.beats
          ? composePromptFromBeats(s.beats, i, s.prompt || '')
          : s.prompt || '',
      );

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

      it('对白时长硬匹配：字数 ÷ 5 + 1 ≤ duration（语速 5 字/秒，字数不含说话人前缀）', () => {
        for (const s of shots) {
          // 字数口径（《导演核心协议》「对白容量口径」）：台词正文含标点，不含"说话人："前缀
          const n = (s.dialogue || '')
            .split('\n')
            .map((line: string) => line.replace(/^[^：:]{1,12}[：:]\s*/, ''))
            .join('')
            .length;
          if (n > 0) {
            expect(s.duration).toBeGreaterThanOrEqual(n / 5 + 1);
          }
        }
      });

      it('台词占比 ≥ 0.7（drama 模式阈值）', () => {
        if (dlgTotal > 0) {
          expect(dlgTotal / total).toBeGreaterThanOrEqual(0.7);
        }
      });

      it('有对白必填 dialogue 字段，且与正文内 {} 文字逐字一致', () => {
        shots.forEach((s: any, i: number) => {
          const inPrompt = extractDialogues(finalPrompts[i]);
          if (inPrompt.length > 0) {
            expect(s.dialogue).toBeTruthy();
            expect(inPrompt).toContain(s.dialogue);
          }
        });
      });

      /**
       * 回归锁（2026-11-12）：上面的断言是**单向**的 ——
       * 只查"正文有对白 ⇒ dialogue 字段有它"，**没查反向**。
       * 于是 §八 的范文镜2 出现「`dialogue` 字段写了台词、正文里却根本没有 {台词}」，
       * 照样全绿 —— 而模型会照抄这个形状（**字段里有、正文里没有** = 视频模型收不到台词）。
       */
      it('声明了 dialogue 就必须真的嵌进正文（反向断言）', () => {
        shots.forEach((s: any, i: number) => {
          if (!s.dialogue) return;
          expect(finalPrompts[i]).toContain(`{${s.dialogue}}`);
        });
      });

      it('结束帧必须带表情/情绪落点（禁止纯动作收尾）', () => {
        shots.forEach((s: any, i: number) => {
          const p = finalPrompts[i];
          if (p.includes('结束于')) {
            const after = p.slice(p.indexOf('结束于'));
            const hasExpr = EXPR_PARTS.some((k) => after.includes(k));
            expect(hasExpr).toBe(true);
          }
        });
      });

      it('画面描述部分（{对白} 之外）零人称代词（V12 红线）', () => {
        const PRON = ['她','他','它','我','你','咱','他们','她们','咱们','此人','对方','那人','这人','人家','自己'];
        const outside = (txt: string) => txt.replace(/\{[^{}]*\}/g, '');
        shots.forEach((s: any, i: number) => {
          const desc = outside(finalPrompts[i]);
          const hits = PRON.filter((k) => desc.includes(k));
          expect(hits).toEqual([]);
        });
        for (const k of ['firstFramePrompt', 'lastFramePrompt']) {
          const desc = outside(ep[k] || '');
          const hits = PRON.filter((x) => desc.includes(x));
          expect(hits).toEqual([]);
        }
        // firstLastFrameVideoPrompt 同样受「禁代词」约束（§九 6 把它纳入检查），
        // 但旧守卫漏了它 —— 范文里出现过「她的脚步」也没被拦下（2026-11-12 复核补上）
        const flv = outside(ep['firstLastFrameVideoPrompt'] || '');
        expect(PRON.filter((x) => flv.includes(x))).toEqual([]);
      });

      /**
       * 第 1 段的 camera 必须是「景别 + 运镜」（本镜的机位），
       * 第 2 段起才是「具名景别」（这一刀的机位类型）。
       * 旧守卫只查第 2 段起 ⇒ 范文把第 1 段写成「过肩镜头」也没被拦下（2026-11-12 复核补上）。
       */
      it('机位段契约：第 1 段 camera 是「景别+运镜」（不是裸具名景别）', () => {
        shots.forEach((s: any) => {
          if (!s.beats?.length) return;
          const first = String(s.beats[0].camera || '');
          expect(first).toBeTruthy();
          // 必须带运镜/机位信息（固定/推/拉/摇/移/跟/环绕/升降/手持…）
          expect(first).toMatch(/固定|推|拉|摇|移|跟|环绕|升降|手持|甩|俯|仰/);
        });
      });

      it('每个 shot 的正文以「镜头N：」开头且序号连续', () => {
        finalPrompts.forEach((p: string, i: number) => {
          expect(p.startsWith(`镜头${i + 1}：`)).toBe(true);
        });
      });

      it('机位段契约：beats 存在时逐段有 camera/text，且第 2 段起是具名景别', () => {
        const NAMED = ['大特写','特写','近景','中近景','中景','远景','全景','过肩镜头','主观镜头','跟拍','环绕','俯拍','仰拍'];
        shots.forEach((s: any) => {
          if (!s.beats) return;
          expect(s.beats.length).toBeGreaterThan(0);
          s.beats.forEach((b: any, i: number) => {
            expect(b.text).toBeTruthy();
            expect(b.camera).toBeTruthy();
            if (i > 0) {
              expect(NAMED.some((n) => b.camera.includes(n))).toBe(true);
            }
            // 不写秒数
            expect(/[0-9]+\s*[s秒]/.test(b.camera || '')).toBe(false);
          });
        });
      });

      /**
       * ↓↓↓ 范文「形状」守卫（2026-11-12 新增/修订）↓↓
       *
       * 背景：模型**逐字模仿范文的形状**。实测 2026-11-12 的两次产出：
       * - 范文里 4 个分镜写的是「一段散文正文」→ 模型 29/29 个分镜也写成一段散文正文；
       * - 改成"每个分镜都 2-3 段"→ 模型又给**每镜都补一个特写**（把"必须拆"做成配额 = 外行做法）。
       * ⇒ 范文的形状必须是**有判断的**：同时演示「该切才切」与「一镜到底」。
       * 守卫只锁"两种形态都要有"，**不锁段数**（段数是导演判断，不是配额）。
       */

      it('形状守卫：全部范文分镜都用 beats 形态（不得出现散文 prompt）', () => {
        shots.forEach((s: any) => {
          expect(s.beats).toBeTruthy();
          expect(s.beats.length).toBeGreaterThanOrEqual(1);
          // 散文形态（prompt 里带「镜头N：」前缀）是模型模仿的对象，必须没有
          expect(s.prompt).toBeFalsy();
        });
      });

      /**
       * 对白归属守卫（2026-11-12）
       *
       * 背景：① 后端 V12 归属红线是「`{对白}` 前 50 字内只能有说话者一个角色名」
       * （≥2 个 → 归属歧义告警）；② H3 IR 的说话人归属是「台词前 100 字内有另一个角色名
       * ⇒ 熔断不归属（speaker 直接丢失）」——过肩正反打若在正打段点名前景那个人，
       * **两条红线同时踩中**。⇒ 范文必须示范「正打段不点名」。
       *
       * ⚠️ 只查**过肩正反打**的 shot：隔门/电话对白（画外声音 + 画面里的人同段）
       * 是**合法的**另一种形态，不能被这条守卫误伤。
       */
      it('形状守卫：过肩正打段里 `{对白}` 前只有说话者一个角色名（不点名前景的肩）', () => {
        shots.forEach((s: any) => {
          const beats: any[] = s.beats || [];
          const isOTS = beats.some((b: any) => (b.camera || '').includes('过肩'));
          if (!isOTS) return;
          beats.forEach((b: any) => {
            const text: string = b.text || '';
            const dlgIdx = text.indexOf('{');
            if (dlgIdx < 0) return; // 没有对白的段（反打段）不受限
            const near = text.slice(0, dlgIdx).slice(-50);
            const names = Array.from(
              new Set(
                Array.from(near.matchAll(/@角色[:：]([^(@\n]+)/g)).map((m) => m[1].trim()),
              ),
            );
            expect(names.length).toBeLessThanOrEqual(1);
          });
        });
      });

      it('形状守卫：过肩正反打必须「有说的一段 + 有听的一段」', () => {
        shots.forEach((s: any) => {
          const beats: any[] = s.beats || [];
          if (!beats.some((b: any) => (b.camera || '').includes('过肩'))) return;
          expect(beats.length).toBeGreaterThanOrEqual(2);
          expect(beats.some((b: any) => /\{[^}]+\}/.test(b.text || ''))).toBe(true);
          expect(beats.some((b: any) => !/\{[^}]+\}/.test(b.text || ''))).toBe(true);
        });
      });

      it('形状守卫：范文必须同时演示「切」与「不切」（段数是决策，不是配额）', () => {
        const segs = shots.map((s: any) => (s.beats || []).length);
        const single = segs.filter((n) => n === 1).length;
        const multi = segs.filter((n) => n > 1).length;
        // 一镜到底的例子必须有（否则模型会学成"每镜必切"）
        expect(single).toBeGreaterThan(0);
        // 该切才切的例子也必须有（否则模型学成"从不切"）
        expect(multi).toBeGreaterThan(0);
        // 单段（不切）占比不低于 1/3 —— 防止范文悄悄退化成"每镜都多段"
        expect(single).toBeGreaterThanOrEqual(Math.floor(segs.length / 3));
      });

      /**
       * 画面分层守卫（2026-11-12 修订）
       *
       * 背景：三层（前景/中景/后景）**不是每镜必配**——那是构图的选择，不是清单。
       * 特写脸部 / 空旷外景 / 干净静物**不该有前景**（硬凑的前景会挡住戏）。
       * ⇒ 守卫只锁：① 后景每镜都要写（任何镜头都有背景）；
       *   ② 前景"写了就必须有内容"；③ 范文要**同时演示有前景与不写前景**。
       */
      it('形状守卫：后景每镜必写；前景有则必须有内容', () => {
        shots.forEach((s: any) => {
          expect(s.layers).toBeTruthy();
          expect(s.layers.background).toBeTruthy();
          if (s.layers.foreground) {
            // 前景写了就必须写清「是什么」，不能是「虚化前景」「色块」这种没内容的写法
            expect(s.layers.foreground).not.toMatch(/^(虚化前景|色块|虚化色块)$/);
          }
        });
      });

      /**
       * 景别感知的表演量（2026-11-12）
       *
       * 背景：微表情是**脸够大才看得见**的东西。
       * 中远景/远景的人物只有几像素高，写「眉峰收紧」既拍不出来也是外行做法，
       * 那种镜头该写的是体态、动线、朝向（看得见的表演）。
       * ⇒ 范文必须自己示范对：中景及更近 ≥2 处微表情，远景 0 处微表情。
       */
      it('形状守卫：微表情按景别给（中景及更近 ≥2 处，远景不写微表情）', () => {
        const WIDE = ['medium_long', 'long'];
        shots.forEach((s: any, i: number) => {
          const p = finalPrompts[i];
          const micro = new Set(
            EXPR_PARTS.filter((k) => p.includes(k)),
          );
          if (WIDE.includes(s.shotType)) {
            expect(micro.size).toBe(0);
          } else {
            expect(micro.size).toBeGreaterThanOrEqual(2);
          }
        });
      });

      it('形状守卫：正文里不得内联「前景：」「后景：」（后端会按 layers 注入 → 重复）', () => {
        // 回归锁：2026-11-12 的范文曾把「后景：…」写进 beat 正文，
        // 而后端又按 layers.background 注入一次 ⇒ 最终正文里后景出现两遍（描述还不一致）。
        shots.forEach((s: any) => {
          (s.beats || []).forEach((b: any) => {
            expect(b.text).not.toContain('前景：');
            expect(b.text).not.toContain('后景：');
          });
        });
      });

      /**
       * 特写/近景不该有前景（2026-11-13 专业口径）
       *
       * 摄影常识：主体占满画面时，前景只会**挡脸/挡动作** —— 戏就没了。
       * ⇒ 范文的特写镜必须把 `foreground` 留空。
       */
      it('形状守卫：特写/大特写镜不写前景（前景会挡脸）', () => {
        shots.forEach((s: any) => {
          if (!['close_up', 'extreme_close_up'].includes(s.shotType)) return;
          expect((s.layers?.foreground || '').trim()).toBe('');
        });
      });

      it('形状守卫：范文要同时演示「用前景」与「不用前景」', () => {
        const fgs = shots.map((s: any) => (s.layers?.foreground || '').trim());
        const withFg = fgs.filter((v) => v.length > 0).length;
        const withoutFg = fgs.filter((v) => v.length === 0).length;
        expect(withFg).toBeGreaterThan(0);
        expect(withoutFg).toBeGreaterThan(0);
        // 不用前景的占比不低于 1/3 —— 防止范文悄悄退化成「每镜都塞前景」
        expect(withoutFg).toBeGreaterThanOrEqual(Math.floor(fgs.length / 3));
      });

      it('形状守卫：每个分镜都声明 emotionWord，且该情绪词真的出现在正文里', () => {
        shots.forEach((s: any, i: number) => {
          expect(s.emotionWord).toBeTruthy();
          expect(finalPrompts[i]).toContain(s.emotionWord);
        });
      });

      it('形状守卫：同一片段内相邻分镜的情绪词不重复', () => {
        for (let i = 1; i < shots.length; i++) {
          expect(shots[i].emotionWord).not.toBe(shots[i - 1].emotionWord);
        }
      });
    },
  );

  /**
   * 形状守卫（2026-11-15）：镜头时长与台词量有**两种形态**，范文必须同时演示。
   * - 快节奏对白镜：台词按「字数 ÷ 5 + 1」取时长（商业短剧默认形态）
   * - 静默对白镜：台词极短、时长留白（刻意的情绪节点）
   * 只演一种 ⇒ 模型只学一种（要么全塞满字念经，要么全空着念不动）。
   */
  it('形状守卫：范文必须同时演示「快节奏对白镜」与「静默对白镜」', () => {
    const rates: number[] = [];
    for (const ep of episodes) {
      for (const s of ep.shots || []) {
        const n = (s.dialogue || '').length;
        if (n > 0 && s.duration > 0) rates.push(n / s.duration);
      }
    }
    expect(rates.length).toBeGreaterThan(0);
    expect(rates.some((r) => r >= 2.5)).toBe(true); // 快节奏形态
    expect(rates.some((r) => r < 1.5)).toBe(true); // 静默形态
  });

  it('形状守卫（全局）：范文必须演示「过肩正反打」（两人同框对话）', () => {
    const hasOTS = episodes.some((ep: any) =>
      (ep.shots || []).some(
        (s: any) =>
          (s.beats || []).length >= 2 &&
          (s.beats || []).some((b: any) => (b.camera || '').includes('过肩')),
      ),
    );
    expect(hasOTS).toBe(true);
  });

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
