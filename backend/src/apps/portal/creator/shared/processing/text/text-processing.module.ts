import { Module } from '@nestjs/common';
import { AiProvidersModule } from '@/shared/providers/ai-providers.module';
import { AiSdkModule } from '@/shared/ai/ai.module';
import { CreatorAiQueueModule } from '@/shared/ai/creator-ai-queue.module';
import { BillingModule } from '@/shared/billing/billing.module';
import { TextProcessingController } from './text-processing.controller';
import { TextProcessingService } from './text-processing.service';

@Module({
  imports: [AiProvidersModule, AiSdkModule, CreatorAiQueueModule, BillingModule],
  controllers: [TextProcessingController],
  providers: [TextProcessingService],
  exports: [TextProcessingService],
})
export class TextProcessingModule {}
