import { Module, Global } from '@nestjs/common';
import { ModelConfigService } from './model-config.service';
import { VariantConcurrencyGuard } from '../ai/application/variant-concurrency.guard';
import { VariantRateLimiter } from '../ai/application/variant-rate-limiter.service';

@Global()
@Module({
  providers: [ModelConfigService, VariantConcurrencyGuard, VariantRateLimiter],
  exports: [ModelConfigService, VariantConcurrencyGuard, VariantRateLimiter],
})
export class ModelConfigModule {}
