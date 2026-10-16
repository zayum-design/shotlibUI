import { Module } from '@nestjs/common';
import { AiProvidersModule } from '@/shared/providers/ai-providers.module';
import { AiSdkModule } from '@/shared/ai/ai.module';
import { UploadModule } from '@/shared/upload/upload.module';
import { BillingModule } from '@/shared/billing/billing.module';
import { VideoProcessingController } from './video-processing.controller';
import { VideoProcessingService } from './video-processing.service';

@Module({
  imports: [AiProvidersModule, AiSdkModule, UploadModule, BillingModule],
  controllers: [VideoProcessingController],
  providers: [VideoProcessingService],
  exports: [VideoProcessingService],
})
export class VideoProcessingModule {}
