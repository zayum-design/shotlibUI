import { Module } from '@nestjs/common';
import { AiProvidersModule } from '@/shared/providers/ai-providers.module';
import { AiSdkModule } from '@/shared/ai/ai.module';
import { UploadModule } from '@/shared/upload/upload.module';
import { ImageProcessingController } from './image-processing.controller';
import { ImageProcessingService } from './image-processing.service';
import { BillingModule } from '@/shared/billing/billing.module';

@Module({
  imports: [AiProvidersModule, AiSdkModule, BillingModule, UploadModule],
  controllers: [ImageProcessingController],
  providers: [ImageProcessingService],
  exports: [ImageProcessingService],
})
export class ImageProcessingModule {}
