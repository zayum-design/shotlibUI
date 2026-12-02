/**
 * characters.service.sheet-layout.spec.ts — 角色设定图版式（2026-11-27）
 *
 * 覆盖两件事：
 * 1. **经典版式逐字节回归**：`sheetLayout` 不传（开关关闭/旧调用方）时，
 *    三条生成链（多视图 / 重生成 / 形象照）的提示词与改动前**逐字节一致**。
 *    基线快照存 `__fixtures__/classic-prompt-baseline.json`，
 *    用 `CAPTURE_CLASSIC_BASELINE=1 npx jest <本文件>` 在**改动前**采集。
 * 2. **设定图版式（avatar_expressions）**：请求带 `sheetLayout` 且有参考头像时——
 *    模板版式句被改写（左栏头像+四格表情 / 右栏三视图脸部透明挖空）、
 *    尾注换成设定图构图硬约束、负面词剔除与头像特写冲突的词、
 *    响应回传实际版式；**无参考头像（纯文生图模型）时回退经典版式**。
 */
import * as fs from 'fs';
import * as path from 'path';
import { CharactersService } from './characters.service';

const BASELINE_PATH = path.join(
  __dirname,
  '__fixtures__',
  'classic-prompt-baseline.json',
);

/** 参考图能力齐备的模型 metadata 桩 */
function refCapableSupports() {
  return { image_to_image: true, reference_image_max_count: 3, negative_prompt: true };
}

/** 纯文生图模型（ComfyUI qwen-image-t2i 类）：消费不了参考图 ⇒ 设定图必须回退经典版式 */
function t2iOnlySupports() {
  return { image_to_image: false, negative_prompt: true };
}

/** 无负面词通道的厂商（模板内嵌负面词行须剔除） */
function noInlineNegativeSupports() {
  return { image_to_image: true, reference_image_max_count: 3, negative_prompt: false };
}

function makeService(supports: () => any = refCapableSupports): any {
  return new CharactersService({} as any, {} as any, {
    getDefaultModelId: () => 'img-model',
    getVariantSupports: () => supports(),
    getReferenceNoteStyle: () => 'indexed',
  } as any);
}

const AVATAR_URL = 'https://example.com/avatar.png';

/** 经典版式基线用例（改动前采集，永不修改语义；新增用例只能追加） */
const CLASSIC_CASES: Array<{ key: string; supports?: () => any; run: (svc: any) => any }> = [
  {
    key: 'views-photo-noavatar',
    run: (svc) =>
      svc.buildViewsGenerationSpec({
        model: 'img-model',
        imagePrompt: '2020年代28岁中国女性，身材高挑，深灰色羊毛西装三件套，黑色尖头高跟鞋',
        aspectRatio: '16:9',
      }),
  },
  {
    key: 'views-photo-avatar',
    run: (svc) =>
      svc.buildViewsGenerationSpec({
        model: 'img-model',
        referenceAvatarUrl: AVATAR_URL,
        imagePrompt: '2020年代28岁中国女性，身材高挑，深灰色羊毛西装三件套，黑色尖头高跟鞋',
        aspectRatio: '16:9',
      }),
  },
  {
    key: 'views-anime-avatar-4k',
    run: (svc) =>
      svc.buildViewsGenerationSpec({
        model: 'img-model',
        referenceAvatarUrl: AVATAR_URL,
        globalPrompt: '新海诚风格画面，柔和光影',
        imagePrompt: '1990年代22岁中国女性，白色连衣裙，帆布鞋',
        styleHint: '日式动漫赛璐璐风格，线条精致',
        styleSystemPrompt: '形象照与多视图子类的画风落地要求：衣料的形制与纹样须符合故事年代',
        aspectRatio: '16:9',
        resolution: '4k',
      }),
  },
  {
    key: 'views-cel-avatar',
    run: (svc) =>
      svc.buildViewsGenerationSpec({
        model: 'img-model',
        referenceAvatarUrl: AVATAR_URL,
        imagePrompt: '2020年代35岁中国男性，黑色立领大衣，皮靴',
        styleHint: '三渲二 cel-shading，块面明暗',
        aspectRatio: '16:9',
      }),
  },
  {
    key: 'views-comfyui-no-inline-negative',
    supports: noInlineNegativeSupports,
    run: (svc) =>
      svc.buildViewsGenerationSpec({
        model: 'img-model',
        referenceAvatarUrl: AVATAR_URL,
        imagePrompt: '2020年代28岁中国女性，深灰色羊毛西装三件套',
        aspectRatio: '16:9',
      }),
  },
  {
    key: 'regen-photo',
    run: (svc) =>
      svc.buildRegenerateGenerationSpec(
        {
          model: 'img-model',
          imagePrompt: '2020年代28岁中国女性，深灰色羊毛西装三件套，黑色尖头高跟鞋',
          aspectRatio: '16:9',
        },
        0,
      ),
  },
  {
    key: 'regen-anime-4k',
    run: (svc) =>
      svc.buildRegenerateGenerationSpec(
        {
          model: 'img-model',
          globalPrompt: '新海诚风格画面',
          imagePrompt: '1990年代22岁中国女性，白色连衣裙，帆布鞋',
          styleHint: '日式动漫赛璐璐风格',
          styleSystemPrompt: '形象照与多视图子类的画风落地要求：鞋履的形制与工艺须符合年代',
          aspectRatio: '16:9',
          resolution: '4k',
        },
        1,
      ),
  },
  {
    key: 'portrait-photo-16x9',
    run: (svc) =>
      svc.buildPortraitGenerationSpec({
        avatarUrl: AVATAR_URL,
        portraitPrompt: '2020年代28岁中国女性，职场通勤装：白色衬衫、黑色西裤、黑色低跟鞋',
        model: 'img-model',
        aspectRatio: '16:9',
      }),
  },
  {
    key: 'portrait-anime-4k',
    run: (svc) =>
      svc.buildPortraitGenerationSpec({
        avatarUrl: AVATAR_URL,
        portraitPrompt: '1990年代22岁中国女性，夏季校服：白衬衫、蓝色百褶裙、黑色皮鞋',
        model: 'img-model',
        styleHint: '日式动漫赛璐璐风格',
        styleSystemPrompt: '形象照与多视图子类的画风落地要求：手上的饰物仅在角色设定允许时出现',
        aspectRatio: '9:16',
        resolution: '4k',
      }),
  },
  {
    key: 'portrait-cel',
    run: (svc) =>
      svc.buildPortraitGenerationSpec({
        avatarUrl: AVATAR_URL,
        portraitPrompt: '2020年代35岁中国男性，黑色立领大衣，皮靴',
        model: 'img-model',
        styleHint: '三渲二 cel-shading',
        aspectRatio: '16:9',
      }),
  },
  {
    key: 'portrait-painting',
    run: (svc) =>
      svc.buildPortraitGenerationSpec({
        avatarUrl: AVATAR_URL,
        portraitPrompt: '1930年代40岁中国男性，长衫，布鞋',
        model: 'img-model',
        styleHint: '水彩油画质感',
        aspectRatio: '3:4',
      }),
  },
];

/** 只留可 JSON 化的字段（spec 里含派生宽高与负面词，全部参与逐字节比对） */
function snapshotSpec(spec: any): Record<string, unknown> {
  return JSON.parse(
    JSON.stringify({
      prompt: spec.prompt,
      negativePrompt: spec.negativePrompt,
      referenceImages: spec.referenceImages,
      aspectRatio: spec.aspectRatio,
      width: spec.width,
      height: spec.height,
      resolution: spec.resolution,
    }),
  );
}

function collectClassicBaseline(): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const c of CLASSIC_CASES) {
    const svc = makeService(c.supports);
    out[c.key] = snapshotSpec(c.run(svc));
  }
  return out;
}

describe('角色图经典版式基线（sheetLayout 不传 ⇒ 与改动前逐字节一致）', () => {
  const capture = process.env.CAPTURE_CLASSIC_BASELINE === '1';

  it(capture ? '采集基线快照' : '三条生成链的提示词/负面词/参考图/尺寸与基线一致', () => {
    const baseline = collectClassicBaseline();
    if (capture) {
      fs.mkdirSync(path.dirname(BASELINE_PATH), { recursive: true });
      fs.writeFileSync(BASELINE_PATH, JSON.stringify(baseline, null, 2), 'utf-8');
      console.log(`[sheet-layout] 经典基线已采集: ${BASELINE_PATH}（${Object.keys(baseline).length} 例）`);
      return;
    }
    expect(fs.existsSync(BASELINE_PATH)).toBe(true);
    const committed = JSON.parse(fs.readFileSync(BASELINE_PATH, 'utf-8')) as Record<string, unknown>;
    for (const [key, snap] of Object.entries(baseline)) {
      expect(committed[key]).toBeDefined();
      // 逐字段断言：失败时给出用例名与字段，便于定位是哪条链的哪个输出漂移
      expect(snap).toEqual(committed[key]);
    }
    expect(Object.keys(baseline).sort()).toEqual(Object.keys(committed).sort());
  });
});

/* ============================ 设定图版式（avatar_expressions） ============================ */

const SHEET_KEY = 'avatar_expressions';

describe('设定图版式：多视图（views）', () => {
  afterEach(() => {
    // 开关用例改了 process.env，逐条还原防串味
    delete process.env.CHARACTER_SHEET_REF;
  });

  it('env 总闸关闭（默认）：即使请求携带 sheetLayout 也走经典版式', () => {
    const svc = makeService();
    const spec = svc.buildViewsGenerationSpec({
      model: 'img-model',
      referenceAvatarUrl: AVATAR_URL,
      imagePrompt: '2020年代28岁中国女性，深灰色羊毛西装三件套',
      aspectRatio: '16:9',
      sheetLayout: SHEET_KEY,
    });
    expect(spec.sheetLayout).toBeUndefined();
    expect(spec.prompt).toContain('要求在同一张图中，按从左至右的顺序');
  });

  it('isCharacterSheetRefEnabled：读 env（true/1/on 不分大小写；缺省/其它值关闭）', () => {
    const svc = makeService();
    process.env.CHARACTER_SHEET_REF = 'true';
    expect(svc.isCharacterSheetRefEnabled()).toBe(true);
    process.env.CHARACTER_SHEET_REF = 'ON';
    expect(svc.isCharacterSheetRefEnabled()).toBe(true);
    process.env.CHARACTER_SHEET_REF = '1';
    expect(svc.isCharacterSheetRefEnabled()).toBe(true);
    process.env.CHARACTER_SHEET_REF = 'false';
    expect(svc.isCharacterSheetRefEnabled()).toBe(false);
    process.env.CHARACTER_SHEET_REF = 'yes';
    expect(svc.isCharacterSheetRefEnabled()).toBe(false);
    delete process.env.CHARACTER_SHEET_REF;
    expect(svc.isCharacterSheetRefEnabled()).toBe(false);
  });

  it('有参考头像：版式句改写 + 设定图尾注 + 负面词剔除特写词 + 响应回传版式', () => {
    process.env.CHARACTER_SHEET_REF = 'true';
    const svc = makeService();
    const spec = svc.buildViewsGenerationSpec({
      model: 'img-model',
      referenceAvatarUrl: AVATAR_URL,
      imagePrompt: '2020年代28岁中国女性，深灰色羊毛西装三件套',
      aspectRatio: '16:9',
      sheetLayout: SHEET_KEY,
    });
    // 响应回传实际版式（前端据此打 sheetAssetId 标记）
    expect(spec.sheetLayout).toBe(SHEET_KEY);
    // 版式句改写：左栏头像表情 + 右栏三视图
    expect(spec.prompt).toContain('版式组成：单张图分左右两栏');
    expect(spec.prompt).toContain('占左栏高度的二分之一');
    expect(spec.prompt).toContain('2×2 四宫格');
    expect(spec.prompt).toContain('微笑');
    expect(spec.prompt).toContain('脸部一律做挖空处理');
    expect(spec.prompt).toContain('直接透明透出背景');
    // 旧的三视图整图版式句不再出现
    expect(spec.prompt).not.toContain('要求在同一张图中，按从左至右的顺序，依次生成同一人物的 正面、侧面、背面');
    expect(spec.prompt).not.toContain('人物面部一律不呈现');
    // 「无文字」被放开为「除四格表情名称外无其他文字」
    expect(spec.prompt).not.toContain('无文字、无水印');
    expect(spec.prompt).toContain('除四格表情名称外无其他文字');
    // 尾注：设定图构图硬约束
    expect(spec.prompt).toContain('左栏头像、四格表情与右栏三视图必须是同一人物');
    // 负面词剔除与头像特写冲突的词
    expect(spec.negativePrompt).not.toContain('close-up');
    expect(spec.negativePrompt).not.toContain('portrait');
    expect(spec.negativePrompt).toContain('blurry');
  });

  it('纯文生图模型（无参考图）：回退经典版式，不回传版式', () => {
    process.env.CHARACTER_SHEET_REF = 'true';
    const svc = makeService(t2iOnlySupports);
    const spec = svc.buildViewsGenerationSpec({
      model: 'img-model',
      referenceAvatarUrl: AVATAR_URL,
      imagePrompt: '2020年代28岁中国女性，深灰色羊毛西装三件套',
      aspectRatio: '16:9',
      sheetLayout: SHEET_KEY,
    });
    expect(spec.sheetLayout).toBeUndefined();
    expect(spec.prompt).not.toContain('版式组成：单张图分左右两栏');
    expect(spec.prompt).toContain('要求在同一张图中，按从左至右的顺序');
  });

  it('不带 sheetLayout：与经典基线逐字节一致（负向锚）', () => {
    const svc = makeService();
    const spec = svc.buildViewsGenerationSpec({
      model: 'img-model',
      referenceAvatarUrl: AVATAR_URL,
      imagePrompt: '2020年代28岁中国女性，深灰色羊毛西装三件套',
      aspectRatio: '16:9',
    });
    expect(spec.sheetLayout).toBeUndefined();
    expect(spec.prompt).not.toContain('版式组成');
  });
});

describe('设定图版式：重生成（regenerate）', () => {
  afterEach(() => {
    delete process.env.CHARACTER_SHEET_REF;
  });

  it('带头像参考：英文模板段落改写 + 参考图接入 + 回传版式', () => {
    process.env.CHARACTER_SHEET_REF = 'true';
    const svc = makeService();
    const spec = svc.buildRegenerateGenerationSpec(
      {
        model: 'img-model',
        referenceAvatarUrl: AVATAR_URL,
        imagePrompt: '2020年代28岁中国女性，深灰色羊毛西装三件套',
        aspectRatio: '16:9',
        sheetLayout: SHEET_KEY,
      },
      0,
    );
    expect(spec.sheetLayout).toBe(SHEET_KEY);
    expect(spec.referenceImages).toEqual([AVATAR_URL]);
    expect(spec.prompt).toContain('split into two columns');
    expect(spec.prompt).toContain('2x2 grid of four frontal headshots');
    expect(spec.prompt).toContain('CUT OUT');
    expect(spec.prompt).toContain('Variation 1.');
    // 旧段落不再出现
    expect(spec.prompt).not.toContain('arranged left-to-right as: front full-body view');
    expect(spec.negativePrompt).not.toContain('close-up');
  });

  it('无头像参考：回退经典版式', () => {
    const svc = makeService();
    const spec = svc.buildRegenerateGenerationSpec(
      {
        model: 'img-model',
        imagePrompt: '2020年代28岁中国女性，深灰色羊毛西装三件套',
        aspectRatio: '16:9',
        sheetLayout: SHEET_KEY,
      },
      0,
    );
    expect(spec.sheetLayout).toBeUndefined();
    expect(spec.referenceImages).toBeUndefined();
    expect(spec.prompt).toContain('arranged left-to-right as: front full-body view');
  });
});

describe('设定图版式：形象照（portrait）', () => {
  afterEach(() => {
    delete process.env.CHARACTER_SHEET_REF;
  });

  it('有头像参考：模板改写 + 尾注 + 回传版式', () => {
    process.env.CHARACTER_SHEET_REF = 'true';
    const svc = makeService();
    const spec = svc.buildPortraitGenerationSpec({
      avatarUrl: AVATAR_URL,
      portraitPrompt: '2020年代28岁中国女性，职场通勤装：白色衬衫、黑色西裤',
      model: 'img-model',
      aspectRatio: '16:9',
      sheetLayout: SHEET_KEY,
    });
    expect(spec.sheetLayout).toBe(SHEET_KEY);
    expect(spec.referenceImages).toEqual([AVATAR_URL]);
    expect(spec.prompt).toContain('版式组成：单张图分左右两栏');
    expect(spec.prompt).toContain('直接透明透出背景');
    expect(spec.negativePrompt).not.toContain('特写');
    expect(spec.negativePrompt).not.toContain('大头照');
    // 尺寸不受版式影响
    expect(spec.aspectRatio).toBe('16:9');
  });

  it('2026-11-27 架构：styleHint 不再切换渲染态模板（画风由分解写入提示词）', () => {
    process.env.CHARACTER_SHEET_REF = 'true';
    const svc = makeService();
    const spec = svc.buildPortraitGenerationSpec({
      avatarUrl: AVATAR_URL,
      portraitPrompt: '1990年代22岁中国女性，夏季校服，2D动漫赛璐璐平涂上色',
      model: 'img-model',
      // 旧入参仍可传（兼容保留），后端不再消费——不得影响提示词
      styleHint: '日式动漫赛璐璐风格',
      aspectRatio: '16:9',
      sheetLayout: SHEET_KEY,
    });
    expect(spec.sheetLayout).toBe(SHEET_KEY);
    expect(spec.prompt).toContain('版式组成：单张图分左右两栏');
    // 渲染态平行模板退役：系统层不再出现任何渲染态质感段
    expect(spec.prompt).not.toContain('真实质感要求');
    expect(spec.prompt).not.toContain('动漫画质感要求');
    // 画风在提示词字段里是合法内容：用户描述（含分解写入的画风词）原样保留
    expect(spec.prompt).toContain('2D动漫赛璐璐平涂上色');
    // 旧入参 styleHint 文本不再注入提示词
    expect(spec.prompt).not.toContain('日式动漫赛璐璐风格');
  });
});
