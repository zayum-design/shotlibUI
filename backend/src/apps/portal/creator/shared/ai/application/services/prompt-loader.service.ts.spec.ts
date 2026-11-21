/**
 * prompt-loader.service.spec.ts — 提示词加载器单测
 *
 * 覆盖两类问题（2026-11-12 一轮反复踩坑）：
 *
 * 1. **内容回归守卫**：关键规则必须真的在加载出来的模板里。
 *    本轮出现过「src 改了、dist 没同步」与「进程缓存没刷新」两种「改了没生效」，
 *    这里用断言把「规则是否真的进了提示词」钉在 CI 里。
 * 2. **缓存按指纹失效**：依赖文件（主模板 + 被内联的共享模板）mtime 变化后，
 *    下一次加载必须返回**新内容**（原实现只按 key 缓存内容、不看文件变化）。
 *
 * ⚠️ 本测试**不写仓库里的任何模板文件** —— 路径解析被抽成 protected 方法，
 * 测试用子类指向临时目录（否则会覆盖他人正在编辑的模板）。
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { PromptLoaderService } from './prompt-loader.service';

/** 把候选路径指向临时目录的加载器（不碰仓库文件） */
class TempDirLoader extends PromptLoaderService {
  constructor(private readonly root: string) {
    super();
  }
  protected override sharedTemplateCandidates(relativePath: string): string[] {
    return [path.join(this.root, `${relativePath}.md`)];
  }
  protected override promptTemplateCandidates(subDir: string, fileName: string): string[] {
    return [path.join(this.root, subDir, fileName)];
  }
}

describe('PromptLoaderService', () => {
  describe('内容回归守卫（真实模板文件）', () => {
    const loader = new PromptLoaderService();

    it('片段分解模板包含机位段（beats）契约与 JSON 示例（2026-11-12）', () => {
      const tpl = loader.loadPromptTemplate('drama', 'drama/episode-generation');
      expect(tpl).toContain('这场戏怎么拍');
      expect(tpl).toContain('beats');
      expect(tpl).toContain('scriptLine');
      // 共享合同（SHOT_LANGUAGE）被内联进主模板
      expect(tpl).toContain('分镜子分镜标注');
      expect(tpl).toContain('情绪词库');
      expect(tpl).toContain('画面分层');
    });

    it('共享合同里的子镜头规则去掉了「两种合法拆法」的歧义（2026-11-12）', () => {
      const tpl = loader.loadPromptTemplate('drama', 'drama/episode-generation');
      expect(tpl).not.toContain('两种合法拆法');
      // 「镜头预算…剩下的内容只能靠镜内分段承载」= 换了个说法的配额制（2026-11-12 复核撤销）
      expect(tpl).not.toContain('剩下的内容只能靠镜内分段承载');
      expect(tpl).toContain('段数与 shot 预算各算各的');
    });

    /**
     * 镜头决策回归守卫（2026-11-12）
     *
     * 背景：前 7 轮把「镜内分段」做成了**配额**（"默认 2 段起""段数=剧本事件句数"
     * "一旦两件事只写一个 beat 就是裸散文必须重写"）——那正是"刻意的必须加"，
     * 模型会给**每镜都补一个特写**，与导演思维相反。
     * ⇒ 模板里必须保留「段数由决策决定 / 不切也合法 / 特写过肩按剧情需要」的表述，
     * 且**不得**残留计数式强制。
     */
    it('镜内分段是镜头决策，不是配额（2026-11-12）', () => {
      const tpl = loader.loadPromptTemplate('drama', 'drama/episode-generation');
      // 决策式表述在位
      expect(tpl).toContain('观众此刻需要看到什么');
      expect(tpl).toContain('段数没有下限');
      expect(tpl).toContain('一镜到底');
      expect(tpl).toContain('不为凑数切');
      // 计数式强制已被移除（出现过即回归）
      expect(tpl).not.toContain('默认 2 段起');
      expect(tpl).not.toContain('一旦有两件事却只写了一个 beat');
      expect(tpl).not.toContain('段数 = 剧本');
    });

    it('特写/过肩按剧情需要触发，不做配额（2026-11-12）', () => {
      const tpl = loader.loadPromptTemplate('drama', 'drama/episode-generation');
      expect(tpl).toContain('特写与过肩不是配额');
      expect(tpl).toContain('两人面对面同框');
      expect(tpl).not.toContain('关键动作特写（强制）');
    });

    /**
     * 画面分层回归守卫（2026-11-12）
     *
     * 背景：三层（前景/中景/后景）被写成了"缺一即不合格"的**清单**——
     * 于是每镜都塞一个前景（外行做法），特写脸被前景挡住 = 戏没了。
     * ⇒ 模板里必须是**构图决策**的表述：前景"要不要用"、后景"怎么处理"，
     * 且**不得**残留"三层缺一即不合格"。
     */
    it('画面分层是构图决策，不是每镜必配三层（2026-11-12）', () => {
      const tpl = loader.loadPromptTemplate('drama', 'drama/episode-generation');
      expect(tpl).toContain('不是每镜必配三层');
      expect(tpl).toContain('框景');
      expect(tpl).toContain('视差');
      expect(tpl).toContain('留空');
      expect(tpl).not.toContain('三层缺一即为不合格');
      expect(tpl).not.toContain('层次虚实三档');
    });

    it('同一 promptType 连续加载返回同一份内容（命中缓存，不重复读盘）', () => {
      const a = loader.loadPromptTemplate('drama', 'drama/episode-generation');
      const b = loader.loadPromptTemplate('drama', 'drama/episode-generation');
      expect(b).toBe(a);
    });

    it('审阅链注入导演核心协议（2026-11-21 复审 M6：注册表声明了 directingCore，模板曾缺占位符 ⇒ 共享合同静默未注入）', () => {
      const tpl = loader.loadPromptTemplate('drama', 'drama/episode-prompt-review');
      // 共享合同被真正注入（占位符已被替换，不是原文残留）
      expect(tpl).not.toContain('{{directingCore}}');
      expect(tpl).not.toContain('{{shotLanguage}}');
      // 导演核心协议里有「对白容量口径」——审阅链要靠它核对
      expect(tpl).toContain('对白容量口径');
    });
  });

  describe('缓存按文件指纹失效', () => {
    let root: string;

    beforeEach(() => {
      root = fs.mkdtempSync(path.join(os.tmpdir(), 'prompt-loader-'));
      // 路径与 TempDirLoader 的候选规则一致：主模板 <root>/<subDir>/<fileName>、共享模板 <root>/<relativePath>.md
      fs.mkdirSync(path.join(root, 'drama'), { recursive: true });
      fs.mkdirSync(path.join(root, 'drama', 'shared'), { recursive: true });
      fs.writeFileSync(
        path.join(root, 'drama', 'EPISODE_GENERATION.md'),
        '主模板 {{shotLanguage}}',
        'utf-8',
      );
      fs.writeFileSync(
        path.join(root, 'drama', 'shared', 'SHOT_LANGUAGE.md'),
        '共享合同 v1',
        'utf-8',
      );
    });

    afterEach(() => {
      fs.rmSync(root, { recursive: true, force: true });
    });

    it('共享模板变更后，下一次加载拿到新内容（指纹失效）', () => {
      const loader = new TempDirLoader(root);
      const first = loader.loadPromptTemplate('drama', 'drama/episode-generation');
      expect(first).toContain('共享合同 v1');

      fs.writeFileSync(
        path.join(root, 'drama', 'shared', 'SHOT_LANGUAGE.md'),
        '共享合同 v2',
        'utf-8',
      );

      const second = loader.loadPromptTemplate('drama', 'drama/episode-generation');
      expect(second).toContain('共享合同 v2');
      expect(second).not.toBe(first);
    });

    it('主模板变更后，下一次加载拿到新内容（指纹失效）', () => {
      const loader = new TempDirLoader(root);
      const first = loader.loadPromptTemplate('drama', 'drama/episode-generation');
      fs.writeFileSync(
        path.join(root, 'drama', 'EPISODE_GENERATION.md'),
        '主模板改 {{shotLanguage}}',
        'utf-8',
      );
      const second = loader.loadPromptTemplate('drama', 'drama/episode-generation');
      expect(second).toContain('主模板改');
      expect(second).not.toBe(first);
    });
  });
});
