/**
 * prompt-loader.genre.spec.ts — 剧本类型（题材）指引注入 单测
 *
 * 覆盖 2026-11-07「剧本分解/片段分解接入创作模式 + 剧本类型」的关键行为：
 * - loadGenreGuide：按题材 id 命中返回 promptGuide；缺省/未命中返回空串
 * - buildEpisodeGenerationPrompt / buildEpisodeShotsRegenerationPrompt：
 *   带 genre → 题材指引块出现在 systemPrompt；不带 → **整块消失且不留占位符**
 * - buildScriptParsingPrompt：创作模式叠加层 + 题材指引块同时注入
 * - 不同题材 → 不同的分镜提示词（本次改动的核心诉求）
 */

import * as path from 'path';
import { PromptLoaderService } from './prompt-loader.service';
import { AIModelService } from '../ai-model.service';
import { TextProcessingService } from '@/shared/processing/text/text-processing.service';

const loader = new PromptLoaderService();
const service = new AIModelService(null as any, loader, null as any);

/** 片段分解模板里新增的题材块标题 */
const GENRE_BLOCK_TITLE = '剧本类型指引（题材专属分镜规则）';
/** 题材块里固定的「分镜落地映射」要求（必须写在 {{#if}} 块内部） */
const GENRE_LANDING_MARKERS = ['典型爽点', '必备元素', '节奏与悬念', '禁忌'];

describe('PromptLoaderService.loadGenreGuide', () => {
  it('缺省题材 → 返回空串（不注入，模板条件块整体移除 → 存量行为不变）', () => {
    expect(loader.loadGenreGuide(undefined)).toBe('');
    expect(loader.loadGenreGuide('')).toBe('');
  });

  it('按题材 id 命中 → 返回该题材的 promptGuide', () => {
    const guide = loader.loadGenreGuide('urban-sweet');
    expect(guide).toContain('都市甜宠');
    expect(guide.length).toBeGreaterThan(100);
  });

  it('未收录的题材 id → 返回空串（不抛错、不注入）', () => {
    expect(loader.loadGenreGuide('not-a-real-genre')).toBe('');
  });

  it('不同题材返回不同内容（题材差异化的数据前提）', () => {
    const sweet = loader.loadGenreGuide('urban-sweet');
    const suspense = loader.loadGenreGuide('suspense');
    expect(sweet).not.toBe(suspense);
    expect(sweet).toContain('都市甜宠');
    expect(suspense).toContain('悬疑推理');
  });

  it('注入文本里的 {{ }} 被中和（护栏：避免破坏 renderTemplate 的条件块配对）', () => {
    const guide = loader.loadGenreGuide('urban-sweet');
    expect(guide).not.toContain('{{');
    expect(guide).not.toContain('}}');
  });
});

describe('AIModelService 片段生成提示词注入题材指引', () => {
  const baseOptions = {
    script: '测试剧本',
    characters: [{ id: 'c1', name: '程晨', description: '测试角色' }],
    scenes: [{ id: 's1', name: '林家客厅（深夜暖灯）' }],
  };

  it('整集生成：带题材 → 题材块 + 落地映射要求出现在提示词里', () => {
    const prompt = service.buildEpisodeGenerationPrompt('deepseek', {
      ...baseOptions,
      genre: 'urban-sweet',
    } as any);
    expect(prompt).toContain(GENRE_BLOCK_TITLE);
    expect(prompt).toContain('都市甜宠');
    for (const marker of GENRE_LANDING_MARKERS) {
      expect(prompt).toContain(marker);
    }
  });

  it('整集生成：不带题材 → 题材块整块消失，且模板不留任何占位符', () => {
    const prompt = service.buildEpisodeGenerationPrompt('deepseek', {
      ...baseOptions,
    } as any);
    expect(prompt).not.toContain(GENRE_BLOCK_TITLE);
    expect(prompt).not.toContain('都市甜宠');
    expect(prompt).not.toContain('{{');
  });

  it('单片段重生成：同样注入题材块（与整集生成同源）', () => {
    const prompt = service.buildEpisodeShotsRegenerationPrompt('deepseek', {
      ...baseOptions,
      description: '一段描述',
      episodeIndex: 0,
      genre: 'suspense',
    } as any);
    expect(prompt).toContain(GENRE_BLOCK_TITLE);
    expect(prompt).toContain('悬疑推理');
  });

  it('单片段重生成：不带题材 → 整块消失且不留占位符', () => {
    const prompt = service.buildEpisodeShotsRegenerationPrompt('deepseek', {
      ...baseOptions,
      description: '一段描述',
      episodeIndex: 0,
    } as any);
    expect(prompt).not.toContain(GENRE_BLOCK_TITLE);
    expect(prompt).not.toContain('{{');
  });

  it('核心诉求：不同剧本类型 → 不同的分镜提示词', () => {
    const sweet = service.buildEpisodeGenerationPrompt('deepseek', {
      ...baseOptions,
      genre: 'urban-sweet',
    } as any);
    const suspense = service.buildEpisodeGenerationPrompt('deepseek', {
      ...baseOptions,
      genre: 'suspense',
    } as any);
    expect(sweet).not.toBe(suspense);
    expect(sweet).toContain('都市甜宠');
    expect(suspense).toContain('悬疑推理');
    // 甜宠题材的提示词里不该出现悬疑题材的专属内容，反之亦然
    expect(sweet).not.toContain('悬疑推理');
    expect(suspense).not.toContain('都市甜宠');
  });

  it('创作模式与剧本类型同时注入时，两个块都在', () => {
    const prompt = service.buildEpisodeGenerationPrompt('deepseek', {
      ...baseOptions,
      creationMode: 'story',
      genre: 'urban-sweet',
    } as any);
    expect(prompt).toContain('创作模式叠加层');
    expect(prompt).toContain(GENRE_BLOCK_TITLE);
    expect(prompt).not.toContain('{{');
  });
});

describe('AIModelService 剧本分解提示词注入创作模式 + 题材', () => {
  const baseOptions = { script: '测试剧本' };

  it('带创作模式 + 题材 → 两个块都注入', () => {
    const prompt = service.buildScriptParsingPrompt('deepseek', {
      ...baseOptions,
      creationMode: 'story',
      genre: 'urban-sweet',
    } as any);
    expect(prompt).toContain('本片创作模式（剧集结构口径');
    expect(prompt).toContain('本片剧本类型（题材口径');
    expect(prompt).toContain('都市甜宠');
    expect(prompt).not.toContain('{{');
  });

  it('缺省（无题材）→ 题材块整块消失，且模板不留任何占位符', () => {
    const prompt = service.buildScriptParsingPrompt('deepseek', {
      ...baseOptions,
    } as any);
    expect(prompt).not.toContain('本片剧本类型（题材口径');
    expect(prompt).not.toContain('{{');
  });

  it('未收录题材 → 题材块消失（不注入错误内容）', () => {
    const prompt = service.buildScriptParsingPrompt('deepseek', {
      ...baseOptions,
      genre: 'not-a-real-genre',
    } as any);
    expect(prompt).not.toContain('本片剧本类型（题材口径');
    expect(prompt).not.toContain('{{');
  });
});

describe('片段分解「请求预览」与真实生成同源', () => {
  /**
   * 预览走 TextProcessingService.loadPromptTemplate（自带 buildTemplateVars 换算
   * aspectRatioGuide），真实生成走 AIModelService.buildEpisodeGenerationPrompt。
   * 两者最终都落到 renderTemplate，但**入参各自组装**——历史上 preview 少传
   * eventBuckets / previousEndingState / 题材，导致用户看到的规则比真实生成少。
   * 本测试锁住「预览同样带题材块、且模板不留占位符」。
   */
  const buildService = () => {
    const modelMetadataService = {
      getPromptPaths: (_modelId: string, promptType: string) => {
        const parts = promptType.split('/');
        const fileName = `${parts.pop()!.replace(/-/g, '_').toUpperCase()}.md`;
        const subDir = parts.join('/');
        return [
          path.join(
            process.cwd(),
            'src/assets/prompts',
            subDir,
            'workflow',
            fileName,
          ),
        ];
      },
    } as any;
    return new TextProcessingService(
      null as any,
      null as any,
      modelMetadataService,
      loader,
    );
  };

  it('预览渲染出同样的题材指引块', () => {
    const svc = buildService();
    const prompt = svc.loadPromptTemplate(
      'drama/episode-generation',
      {
        script: '测试剧本',
        characters: '- 程晨: 测试角色',
        scenes: '- 林家客厅: 测试场景',
        props: '- 怀表: 测试道具',
        episodeModeGuide: loader.loadEpisodeModeOverlay('story'),
        genreGuide: loader.loadGenreGuide('urban-sweet'),
        styleGuide: '电影风格：写实',
        aspectRatio: '9:16',
        previousEndingState: '上集结尾定格：程晨站在门口',
        eventBuckets: 'thisEpisode: 事件A',
      },
      'deepseek',
    );
    expect(prompt).toContain(GENRE_BLOCK_TITLE);
    expect(prompt).toContain('都市甜宠');
    // 事件分桶/连续性锚点/画幅合同也必须出现在预览里（与真实生成一致）
    expect(prompt).toContain('事件A');
    expect(prompt).toContain('上集结尾定格');
    expect(prompt).toContain('本片画幅：9:16');
    expect(prompt).not.toContain('{{');
  });

  it('预览不带题材 → 题材块整块消失且不留占位符', () => {
    const svc = buildService();
    const prompt = svc.loadPromptTemplate(
      'drama/episode-generation',
      {
        script: '测试剧本',
        characters: '- 程晨: 测试角色',
        scenes: '- 林家客厅: 测试场景',
        props: '- 怀表: 测试道具',
        episodeModeGuide: loader.loadEpisodeModeOverlay('story'),
        styleGuide: '电影风格：写实',
      },
      'deepseek',
    );
    expect(prompt).not.toContain(GENRE_BLOCK_TITLE);
    expect(prompt).not.toContain('{{');
  });
});
