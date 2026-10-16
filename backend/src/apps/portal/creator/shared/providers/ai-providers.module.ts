import { Module, forwardRef } from '@nestjs/common';
import { AppConfigModule } from '@/shared/config/config.module';
import { ModelConfigService } from './model-config.service';
import { VolcEngineOutpaintService } from './volcengine/volcengine-outpaint.service';

import { AiSdkModule } from '@/shared/ai/ai.module';

@Module({
  imports: [AppConfigModule, AiSdkModule],
  providers: [ModelConfigService, VolcEngineOutpaintService],
  exports: [ModelConfigService, VolcEngineOutpaintService],
})
export class AiProvidersModule {}
