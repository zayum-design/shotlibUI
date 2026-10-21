import { Module } from '@nestjs/common';
import { BullModule } from '@nestjs/bull';
import { QueueStatusController } from './queue-status.controller';
import { creatorAiQueueProviders } from './creator-ai-queue.monitor';
import { UploadModule } from '@/shared/upload/upload.module';

const redisEnabled = process.env.REDIS_ENABLED !== 'false';

/**
 * Creator 统一 AI 队列模块
 * 所有 Creator 子模块（drama/music/mv/advertisement/text-processing）通过此模块
 * 共享同一个 creator-ai-generation 队列，避免多实例注册导致 "Missing process handler" 错误
 */
@Module({
  imports: [
    ...(redisEnabled
      ? [BullModule.registerQueue({ name: 'creator-ai-generation' }), UploadModule]
      : []),
  ],
  controllers: [...(redisEnabled ? [QueueStatusController] : [])],
  providers: creatorAiQueueProviders,
  exports: [...(redisEnabled ? [BullModule] : [])],
})
export class CreatorAiQueueModule {}
