import { Module } from '@nestjs/common';
import { BillingModule } from '@/shared/billing/billing.module';
import { TTSProcessingController } from './tts-processing.controller';
import { TTSProcessingService } from './tts-processing.service';

@Module({
  imports: [BillingModule],
  controllers: [TTSProcessingController],
  providers: [TTSProcessingService],
  exports: [TTSProcessingService],
})
export class TTSProcessingModule {}
