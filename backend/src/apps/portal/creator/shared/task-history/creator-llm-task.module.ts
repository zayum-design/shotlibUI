import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { CreatorLlmTaskEntity } from './entities/creator-llm-task.entity';
import { CreatorLlmTaskService } from './creator-llm-task.service';
import { CreatorLlmTaskController } from './creator-llm-task.controller';

@Module({
  imports: [TypeOrmModule.forFeature([CreatorLlmTaskEntity])],
  controllers: [CreatorLlmTaskController],
  providers: [CreatorLlmTaskService],
  exports: [CreatorLlmTaskService],
})
export class CreatorLlmTaskModule {}
