import { Global, Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { MinimaxH3PromptCacheEntity } from './entities/minimaxh3-prompt-cache.entity';
import { MinimaxH3IrService } from './minimaxh3-ir.service';
import { VideoProcessingModule } from '@/shared/processing/video/video-processing.module';
// ModelConfigModule 是 @Global,ModelConfigService 可直接注入,无需显式导入

/**
 * MiniMax H3 Context-IR 本地化处理(厂商隔离)。
 * @Global:适配器经 adapter-init 手工实例化(非 DI),全局导出后才能注入 AdapterInitService;
 * 控制器薄端点与 adapter 共用本服务的单例(含 inflight 单飞与表读写)。
 */
@Global()
@Module({
  imports: [TypeOrmModule.forFeature([MinimaxH3PromptCacheEntity]), VideoProcessingModule],
  providers: [MinimaxH3IrService],
  exports: [MinimaxH3IrService],
})
export class MinimaxH3IrModule {}
