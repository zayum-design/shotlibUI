import { IsString, IsOptional, IsInt, IsArray } from 'class-validator';

export class UpdateLlmTaskDto {
  @IsString()
  @IsOptional()
  status?: 'running' | 'polling' | 'completed' | 'failed' | 'cancelled';

  @IsOptional()
  response_data?: Record<string, unknown>;

  // 前端拿到远端 videoTaskId / Bull jobId 后回写（视频防重的远端核验与刷新恢复依赖）；
  // 全局 ValidationPipe whitelist:true，缺此字段会被静默剥离
  @IsOptional()
  request_data?: Record<string, unknown>;

  @IsArray()
  @IsString({ each: true })
  @IsOptional()
  resource_urls?: string[];

  @IsString()
  @IsOptional()
  error_message?: string;

  @IsInt()
  @IsOptional()
  duration_ms?: number;
}
