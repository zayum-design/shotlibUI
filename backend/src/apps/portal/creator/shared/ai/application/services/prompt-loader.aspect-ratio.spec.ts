/**
 * prompt-loader.aspect-ratio.spec.ts — 画幅镜头合同注入 单测
 *
 * 覆盖 2026-11-06「片段生成画幅镜头合同」的关键行为：
 * - loadAspectRatioGuide：按画幅抽节、归一化、未命中回退通用节、缺省不注入
 * - buildEpisodeGenerationPrompt / buildEpisodeShotsRegenerationPrompt：
 *   注入后合同节出现在 systemPrompt 里，且**只出现对应画幅那一节**
 * - TextProcessingService：模板渲染注入画幅合同；发给模型的 parameters 里**没有** aspectRatio
 */

import * as path from 'path';
import { PromptLoaderService } from './prompt-loader.service';
import { AIModelService } from '../ai-model.service';
import { TextProcessingService } from '@/shared/processing/text/text-processing.service';

const loader = new PromptLoaderService();

/** 合同里各画幅节的特征串（用于断言「只注入了一节」） */
const SECTION_MARKERS: Record<string, string[]> = {
  '9:16': ['主体必须居中', '禁止**'],
  '16:9': ['左右站位成立', '横向运动是横屏'],
  '1:1': ['方形', '前后错位'],
  '21:9': ['宽银幕', '横向关系是主角'],
};

describe('PromptLoaderService.loadAspectRatioGuide', () => {
  it('缺省画幅 → 返回空串（不注入，行为退化为改动前）', () => {
    expect(loader.loadAspectRatioGuide(undefined)).toBe('');
    expect(loader.loadAspectRatioGuide('')).toBe('');
  });

  it('按画幅抽出对应那一节', () => {
    const guide = loader.loadAspectRatioGuide('9:16');
    expect(guide).toContain('本片画幅：9:16');
    expect(guide).toContain('主体必须居中');
  });

  it('只注入一节：9:16 的合同里不含 16:9/21:9 的规则', () => {
    const guide = loader.loadAspectRatioGuide('9:16');
    // 用**各画幅专有**的特征串判定（通用前言对所有画幅都注入，不参与判定）
    expect(guide).not.toContain('左右站位成立'); // 16:9 专有
    expect(guide).not.toContain('横向关系是主角'); // 21:9 专有
    expect(guide).not.toContain('方形（社交平台方图）'); // 1:1 专有
    expect(guide).not.toContain('本片画幅：16:9');
  });

  it('通用前言（优先级语义）与画幅节一起注入', () => {
    const guide = loader.loadAspectRatioGuide('21:9');
    expect(guide).toContain('优先级声明');
    expect(guide).toContain('不得因为画幅不同就废止');
    expect(guide).toContain('别照抄基座范文');
  });

  it('16:9 拿到的是横屏规则', () => {
    const guide = loader.loadAspectRatioGuide('16:9');
    expect(guide).toContain('本片画幅：16:9');
    expect(guide).toContain('左右站位成立');
    expect(guide).not.toContain('主体必须居中');
  });

  it('归一化：9x16 / 9X16 / 带空格 / 全角冒号都认', () => {
    for (const r of ['9x16', '9X16', ' 9:16 ', '9：16']) {
      expect(loader.loadAspectRatioGuide(r)).toContain('本片画幅：9:16');
    }
  });

  it('未收录的画幅（4:3）→ 回退通用节（保守写法）', () => {
    const guide = loader.loadAspectRatioGuide('4:3');
    expect(guide).toContain('本片画幅：通用');
    expect(guide).toContain('主体居中');
  });

  it('合同里每一节都带构图/运镜/景别与正确示例', () => {
    for (const ratio of ['9:16', '16:9', '1:1', '21:9']) {
      const guide = loader.loadAspectRatioGuide(ratio);
      expect(guide).toContain('### 构图');
      expect(guide).toContain('### 运镜');
      expect(guide).toContain('### 景别倾向');
      expect(guide).toContain('### 正确示例');
    }
  });
});

describe('AIModelService 片段生成提示词注入画幅合同', () => {
  const service = new AIModelService(null as any, loader, null as any);

  const baseOptions = {
    script: '测试剧本',
    characters: [{ id: 'c1', name: '程晨', description: '测试角色' }],
    scenes: [{ id: 's1', name: '林家客厅（深夜暖灯）' }],
  };

  it('整集生成：注入对应画幅那一节，其余画幅不混入', () => {
    const prompt = service.buildEpisodeGenerationPrompt('deepseek', {
      ...baseOptions,
      aspectRatio: '9:16',
    } as any);
    expect(prompt).toContain('本片画幅：9:16');
    expect(prompt).toContain('主体必须居中');
    expect(prompt).not.toContain('本片画幅：16:9');
    expect(prompt).not.toContain('本片画幅：21:9');
  });

  it('整集生成：缺省画幅 → 不注入合同块（模板里不留占位符）', () => {
    const prompt = service.buildEpisodeGenerationPrompt('deepseek', {
      ...baseOptions,
    } as any);
    expect(prompt).not.toContain('aspectRatioGuide');
    expect(prompt).not.toContain('本片画幅');
    expect(prompt).not.toContain('{{');
  });

  it('单片段重生成：同样注入对应画幅那一节', () => {
    const prompt = service.buildEpisodeShotsRegenerationPrompt('deepseek', {
      ...baseOptions,
      description: '一段描述',
      episodeIndex: 0,
      aspectRatio: '21:9',
    } as any);
    expect(prompt).toContain('本片画幅：21:9');
    expect(prompt).not.toContain('本片画幅：9:16');
  });
});

describe('TextProcessingService 画幅合同注入与参数剔除', () => {
  const buildService = (captured: any) => {
    const modelSDK = {
      process: jest.fn(async (req: any) => {
        captured.request = req;
        return {
          success: true,
          data: { content: 'ok' },
          metadata: { tokens: 0, rawResponse: '' },
        };
      }),
    } as any;
    // 模板路径解析桩（同 base.adapter.getPromptPaths 的口径）
    const modelMetadataService = {
      getPromptPaths: (_modelId: string, promptType: string) => {
        const parts = promptType.split('/');
        const fileName = `${parts.pop()!.replace(/-/g, '_').toUpperCase()}.md`;
        const subDir = parts.join('/');
        return [
          path.join(process.cwd(), 'src/assets/prompts', subDir, 'workflow', fileName),
          path.join(process.cwd(), 'src/assets/prompts', subDir, 'instant', fileName),
          path.join(process.cwd(), 'dist/assets/prompts', subDir, 'instant', fileName),
        ];
      },
    } as any;
    const svc = new TextProcessingService(
      null as any,
      modelSDK,
      modelMetadataService,
      loader,
    );
    return svc;
  };

  it('模板渲染注入画幅合同（instant 场景分镜生成链路）', () => {
    const captured: any = {};
    const svc = buildService(captured);
    const prompt = svc.loadPromptTemplate(
      'drama/scene-shots-generation',
      { aspectRatio: '9:16' },
      'deepseek',
    );
    expect(prompt).toContain('本片画幅：9:16');
    expect(prompt).not.toContain('本片画幅：16:9');
  });

  it('发给模型的 parameters 里没有 aspectRatio（只用于模板渲染）', async () => {
    const captured: any = {};
    const svc = buildService(captured);
    await svc.process({
      modelId: 'deepseek',
      type: 'generation' as any,
      input: 'x',
      promptType: 'drama/scene-shots-generation',
      parameters: { temperature: 0.8, aspectRatio: '9:16' },
    } as any);
    expect(captured.request.parameters.aspectRatio).toBeUndefined();
    expect(captured.request.parameters.temperature).toBe(0.8);
    // 提示词里仍然带着画幅合同
    expect(captured.request.systemPrompt).toContain('本片画幅：9:16');
  });

  it('缺省画幅 → 提示词里不注入合同，且不影响原有参数', async () => {
    const captured: any = {};
    const svc = buildService(captured);
    await svc.process({
      modelId: 'deepseek',
      type: 'generation' as any,
      input: 'x',
      promptType: 'drama/scene-shots-generation',
      parameters: { temperature: 0.8 },
    } as any);
    expect(captured.request.systemPrompt).not.toContain('本片画幅');
    expect(captured.request.parameters.temperature).toBe(0.8);
  });
});
