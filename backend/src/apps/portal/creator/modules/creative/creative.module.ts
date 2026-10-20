import { Module } from '@nestjs/common';
import { AiProvidersModule } from '@/shared/providers/ai-providers.module';
import { CommonModule } from '@/shared/common/common.module';
import { BillingModule } from '@/shared/billing/billing.module';
import { AiGenerationUtilsService } from '@/shared/application/services/ai-generation-utils.service';
import { PresetService } from '@/shared/application/services/preset.service';
import { CreatorAiQueueModule } from '@/shared/ai/creator-ai-queue.module';
import { CreatorLlmTaskModule } from '@/shared/task-history/creator-llm-task.module';
import { CreativeController } from './interfaces/controllers/creative.controller';

/**
 * 创意模块（短视频创作 step1：类型预设 + 创意生成）。
 * 成片链路复用 drama 模块端点，本模块不持有任何生成链路实体。
 */
@Module({
  imports: [
    AiProvidersModule,
    CommonModule,
    BillingModule,
    CreatorAiQueueModule,
    CreatorLlmTaskModule,
  ],
  controllers: [CreativeController],
  providers: [AiGenerationUtilsService, PresetService],
})
export class CreativeModule {}
