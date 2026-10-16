import { Module } from '@nestjs/common';
import { AiProvidersModule } from '@/shared/providers/ai-providers.module';
import { ModelRegistryController } from './model-registry.controller';

@Module({
  imports: [AiProvidersModule],
  controllers: [ModelRegistryController],
})
export class ModelRegistryModule {}
