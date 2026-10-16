import { IsString, IsOptional, IsInt, IsArray } from 'class-validator';

export class UpdateLlmTaskDto {
  @IsString()
  @IsOptional()
  status?: 'running' | 'polling' | 'completed' | 'failed' | 'cancelled';

  @IsOptional()
  response_data?: Record<string, unknown>;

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
