import {
  IsString,
  IsOptional,
  IsInt,
  IsJSON,
  IsArray,
  IsNumber,
} from 'class-validator';

export class CreateLlmTaskDto {
  @IsString()
  project_type: string;

  @IsString()
  @IsOptional()
  project_id?: string;

  @IsString()
  @IsOptional()
  sub_id?: string;

  @IsString()
  task_type: string;

  @IsString()
  @IsOptional()
  task_name?: string;

  @IsString()
  @IsOptional()
  prompt?: string;

  @IsOptional()
  request_data?: Record<string, unknown>;

  @IsString()
  @IsOptional()
  model_id?: string;

  @IsInt()
  @IsOptional()
  credits_used?: number;
}
