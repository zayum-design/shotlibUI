/**
 * IR 出口补挂回归(2026-11-02):表演质量块在首次生成与缓存复用路径都会经
 * resolveForSubmit → spliceSupplementaryBlocks 补挂一次;纯 IR 详情不存该块是当前设计。
 */
describe('MinimaxH3IrService spliceSupplementaryBlocks', () => {
  let ServiceClass: any;
  let oldBackend: string | undefined;

  beforeAll(() => {
    oldBackend = process.env.MINIMAXH3_IR_BACKEND;
    process.env.MINIMAXH3_IR_BACKEND = 'openh3';
    ServiceClass = require('./minimaxh3-ir.service').MinimaxH3IrService;
  });

  afterAll(() => {
    if (oldBackend === undefined) delete process.env.MINIMAXH3_IR_BACKEND;
    else process.env.MINIMAXH3_IR_BACKEND = oldBackend;
  });

  it('纯 IR 详情不含表演块,最终提交恰好补挂一次', () => {
    const svc = Object.create(ServiceClass.prototype);
    svc.debug = false;
    svc.videoProcessing = {
      appendVideoPromptDirectives: (text: string) => `${text}\n\n无字幕、无水印`,
      appendVideoAudioDirective: (text: string) =>
        `${text}\n\n禁止生成背景音乐，但环境音必须要有`,
    };
    const rawPrompt = [
      '【表演指令——角色必须活着，不能只是张嘴】',
      '每个角色此刻都要有目标与阻碍，用行为和微表情去追逐。',
      '',
      '【分镜1】荷官报牌。',
    ].join('\n');
    const irOutput = 'subject_definitions:\n<Subject 1> is the dealer.';
    const finalText = svc.spliceSupplementaryBlocks(irOutput, rawPrompt);
    expect(irOutput).not.toContain('【表演指令');
    expect(finalText.match(/【表演指令——角色必须活着，不能只是张嘴】/g)).toHaveLength(1);
    expect(finalText).toContain('无字幕、无水印');
    expect(finalText.indexOf('【表演指令')).toBeGreaterThan(irOutput.length);
  });

  it('IR 产物已含表演块时不重复补挂', () => {
    const svc = Object.create(ServiceClass.prototype);
    svc.debug = false;
    svc.videoProcessing = {
      appendVideoPromptDirectives: (text: string) => text,
      appendVideoAudioDirective: (text: string) => text,
    };
    const perf = [
      '【表演指令——角色必须活着，不能只是张嘴】',
      '每个角色此刻都要有目标与阻碍。',
    ].join('\n');
    const finalText = svc.spliceSupplementaryBlocks(`subject_definitions:\n${perf}`, perf);
    expect(finalText.match(/【表演指令——角色必须活着，不能只是张嘴】/g)).toHaveLength(1);
  });
});
