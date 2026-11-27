/**
 * IR「音频口径校验失败」必须**不可重试**(2026-11-23 复审)
 *
 * 问题:IR 产出里出现占位稿(如 "Quiet, hollow ambient room tone" 这类描述性占位
 * 而非真实音效描述)时,旧实现抛的是**普通 Error** → `isIrRetryable()` 对无法识别的
 * 消息**默认返回 true** → 被当作可重试 → official 通道**每次重试都重新向 MiniMax
 * 云端 POST 一次 Context-IR 任务(计费)** → 白烧 N 次云端调用后整条 IR 仍失败
 * (文档统计:三库里 18 条 official 占位稿正好命中这条路径)。
 *
 * 修法(沿用项目既有的**结构化标记**口径,不按文案关键词判可恢复性):
 *   ① 三处抛出点改成 `ModelException(..., 'IR_AUDIO_PROTOCOL_INVALID', 400, false,
 *      { unrecoverable: true })`;
 *   ② `isIrRetryable()` 泛化:任何 `details.unrecoverable === true` 的 ModelException
 *      一律不可重试(此前只认三个固定 code,其余落到文案匹配 → 默认 true)。
 */
import * as fs from 'fs';
import * as path from 'path';
import { ModelException } from '@/shared/ai/domain/exceptions/model.exception';
import { MinimaxH3IrService } from './minimaxh3-ir.service';

const ServiceClass = MinimaxH3IrService as unknown as new () => {
  isIrRetryable(e: Error): boolean;
};

const makeService = () =>
  Object.create(ServiceClass.prototype) as {
    isIrRetryable(e: Error): boolean;
  };

describe('IR 音频口径校验失败 → 不可重试', () => {
  it('带 unrecoverable 标记的错误 → 不可重试(不重发付费云端任务)', () => {
    const svc = makeService();
    const e = new ModelException(
      'Context-IR 音频口径校验失败: Quiet, hollow ambient room tone',
      'IR_AUDIO_PROTOCOL_INVALID',
      400,
      false,
      { unrecoverable: true },
    );
    expect(svc.isIrRetryable(e)).toBe(false);
  });

  it('任何 details.unrecoverable=true 的 ModelException → 不可重试(结构化标记优先)', () => {
    const svc = makeService();
    // 未知 code 也一样:标记的语义就是「别重试」
    const e = new ModelException(
      '某个厂商自定义的确定性拒绝',
      'SOME_OTHER_VENDOR_CODE',
      400,
      false,
      { unrecoverable: true },
    );
    expect(svc.isIrRetryable(e)).toBe(false);
  });

  it('未标记的错误仍按原口径(网络类可重试 / 4xx 不可重试)', () => {
    const svc = makeService();
    expect(svc.isIrRetryable(new Error('HTTP 500 server error'))).toBe(true);
    expect(svc.isIrRetryable(new Error('HTTP 429 rate limited'))).toBe(true);
    expect(svc.isIrRetryable(new Error('HTTP 400 bad request'))).toBe(false);
    expect(svc.isIrRetryable(new Error('IR 已中止'))).toBe(false);
  });

  it('三处音频口径抛出点都带结构化标记(源码级防回归)', () => {
    // 防止将来有人把它改回普通 Error(又变成可重试 → 白烧付费云端调用)
    const src = fs.readFileSync(
      path.join(__dirname, 'minimaxh3-ir.service.ts'),
      'utf-8',
    );
    // 不允许再出现「音频口径校验失败」+ 普通 Error 的组合
    expect(src).not.toMatch(
      /throw new Error\(`[^`]*音频口径校验失败/,
    );
    // 错误码常量 1 处 + 三个抛出点 + isIrRetryable 判定 1 处
    const hits = src.match(/IR_AUDIO_PROTOCOL_INVALID/g) || [];
    expect(hits.length).toBeGreaterThanOrEqual(5);
  });
});
