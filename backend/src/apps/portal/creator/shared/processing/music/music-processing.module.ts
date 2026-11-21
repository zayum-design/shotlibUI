import { Module } from '@nestjs/common';
import { WorkspaceModule } from '@/modules/workspace/workspace.module';
import { AppConfigModule } from '@/shared/config/config.module';
import { AiSdkModule } from '@/shared/ai/ai.module';
import { AiProvidersModule } from '@/shared/providers/ai-providers.module';
import { CreatorAiQueueModule } from '@/shared/ai/creator-ai-queue.module';
import { BillingModule } from '@/shared/billing/billing.module';
import { MusicProcessingService } from './music-processing.service';
import { MusicPromptService } from './music-prompt.service';
import { MusicProcessingController } from './music-processing.controller';
// ⚠️ 不引入 CreditsModule(2026-11-15 修正):开源版无 shared/credits 目录
// (积分体系是商业版功能,见 shared/billing/billing.module.ts 的说明),
// 且 music-processing.service 本身也没有任何积分注入/引用 —— 那两行是商业版接线误搬,
// 会让 backend 构建报「Cannot find module '@/shared/credits/credits.module'」。

/**
 * 音乐处理模块
 * 原属 music 创作模块,因 AI 任务队列处理器(ai-job.processor)需消费
 * generate-music 任务,下沉为共享处理设施,供 drama/music 等模块复用。
 *
 * 短剧配乐入口：
 * - MusicProcessingController：配乐类型目录 / 音乐提示词生成 / 音乐模型 / 音乐生成提交
 * - MusicPromptService：按当前创作信息产出每类配乐的音乐提示词（文本模型）
 */
@Module({
  imports: [
    WorkspaceModule,
    AppConfigModule,
    AiSdkModule,
    AiProvidersModule,
    CreatorAiQueueModule,
    BillingModule,
  ],
  controllers: [MusicProcessingController],
  providers: [MusicProcessingService, MusicPromptService],
  exports: [MusicProcessingService, MusicPromptService],
})
export class MusicProcessingModule {}
