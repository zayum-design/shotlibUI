import { Module } from '@nestjs/common';
import { VoiceProcessingController } from './voice-processing.controller';
import { VoiceProcessingService } from './voice-processing.service';

@Module({
  controllers: [VoiceProcessingController],
  providers: [VoiceProcessingService],
  exports: [VoiceProcessingService],
})
export class VoiceProcessingModule {}
