import { Module, forwardRef } from '@nestjs/common';
import { AiProvidersModule } from '@/shared/providers/ai-providers.module';
import { AiSdkModule } from '@/shared/ai/ai.module';
import { AIModelService } from '@/shared/ai/application/ai-model.service';

@Module({
  imports: [forwardRef(() => AiProvidersModule), AiSdkModule],
  providers: [AIModelService],
  exports: [AIModelService],
})
export class CommonModule {}
