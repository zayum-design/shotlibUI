import {
  Controller,
  Get,
  Post,
  Put,
  Delete,
  Body,
  Param,
  Query,
  ParseIntPipe,
} from '@nestjs/common';
import { CreatorLlmTaskService } from './creator-llm-task.service';
import { CreateLlmTaskDto } from './dto/create-llm-task.dto';
import { UpdateLlmTaskDto } from './dto/update-llm-task.dto';
import { QueryLlmTaskDto } from './dto/query-llm-task.dto';
import { CurrentUser } from '@core/common/decorators/current-user.decorator';

@Controller('api/creator/llm-tasks')
export class CreatorLlmTaskController {
  constructor(private readonly taskService: CreatorLlmTaskService) {}

  @Post()
  async create(
    @CurrentUser('id') userId: number,
    @Body() dto: CreateLlmTaskDto,
  ) {
    const task = await this.taskService.create(userId, dto);
    return { success: true, data: task };
  }

  @Put(':id')
  async update(
    @CurrentUser('id') userId: number,
    @Param('id', ParseIntPipe) taskId: number,
    @Body() dto: UpdateLlmTaskDto,
  ) {
    const task = await this.taskService.update(userId, taskId, dto);
    return { success: true, data: task };
  }

  @Get()
  async findAll(
    @CurrentUser('id') userId: number,
    @Query() query: QueryLlmTaskDto,
  ) {
    const result = await this.taskService.findAll(userId, query);
    return { success: true, data: result.items, total: result.total };
  }

  @Delete(':id')
  async remove(
    @CurrentUser('id') userId: number,
    @Param('id', ParseIntPipe) taskId: number,
  ) {
    await this.taskService.remove(userId, taskId);
    return { success: true };
  }

  @Delete()
  async bulkRemove(
    @CurrentUser('id') userId: number,
    @Query('action') action: string,
  ) {
    if (action === 'clear-completed') {
      await this.taskService.removeCompleted(userId);
    } else if (action === 'clear-all') {
      await this.taskService.removeAll(userId);
    } else {
      return { success: false, message: '无效的操作参数' };
    }
    return { success: true };
  }
}
