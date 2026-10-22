import { Module } from '@nestjs/common';
import { AiProvidersModule } from '@/shared/providers/ai-providers.module';
import { AiSdkModule } from '@/shared/ai/ai.module';
import { UploadModule } from '@/shared/upload/upload.module';
import { CreatorAiQueueModule } from '@/shared/ai/creator-ai-queue.module';
import { ImageProcessingController } from './image-processing.controller';
import { ImageProcessingService } from './image-processing.service';
import { BillingModule } from '@/shared/billing/billing.module';

@Module({
  imports: [
    AiProvidersModule,
    AiSdkModule,
    BillingModule,
    UploadModule,
    // 异步图片生成(generate-image 队列)依赖共享队列注入
    CreatorAiQueueModule,
  ],
  controllers: [ImageProcessingController],
  providers: [ImageProcessingService],
  exports: [ImageProcessingService],
})
export class ImageProcessingModule {}
