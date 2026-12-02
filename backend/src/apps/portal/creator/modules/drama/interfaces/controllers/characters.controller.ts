import {
  Body,
  Controller,
  Get,
  NotFoundException,
  Param,
  Post,
  Req,
  Optional,
  HttpException,
  HttpStatus,
} from '@nestjs/common';
import type { Request } from 'express';
import { ApiTags, ApiOperation, ApiResponse } from '@nestjs/swagger';
import { CurrentUser } from '@core/common/decorators/current-user.decorator';
import type { Queue } from 'bull';
import { InjectQueue } from '@nestjs/bull';
import * as fs from 'fs/promises';
import * as fsSync from 'fs';
import * as path from 'path';
import { randomUUID } from 'crypto';
import {
  GenerateAvatarRequest,
  GenerateAvatarResponse,
  GenerateViewsRequest,
  GenerateViewsResponse,
  RegenerateViewRequest,
  RegenerateViewResponse,
  ExpandViewRequest,
  ExpandViewResponse,
  GenerateCharacterPortraitRequest,
  GenerateCharacterPortraitResponse,
} from '../../application/dto/character.dto';
import { CharactersService } from '../../application/services/characters.service';
import { ImageProcessingService } from '@/shared/processing/image/image-processing.service';
import { imageResolutionLongSide } from '@/shared/processing/image/image-resolution';
import { ModelMetadataService } from '@/shared/ai/application/model-metadata.service';
import { ModelConfigService } from '@/shared/providers/model-config.service';
import { CostPolicy } from '@/shared/billing/cost-policy';
import { AiGenerationUtilsService } from '@/shared/application/services/ai-generation-utils.service';

@Controller('api/creator/character')
@ApiTags('characters')
export class CharactersController {
  constructor(
    private readonly charactersService: CharactersService,
    private readonly imageProcessingService: ImageProcessingService,
    private readonly modelMetadataService: ModelMetadataService,
    private readonly modelConfigService: ModelConfigService,
    private readonly costPolicy: CostPolicy,
    private readonly utilsService: AiGenerationUtilsService,
    @Optional()
    @InjectQueue('creator-ai-generation')
    private readonly aiQueue?: Queue,
  ) {}

  // 委托给 utilsService 的快捷方法
  private getDefaultImageModelId(): string {
    return this.utilsService.getDefaultImageModelId();
  }
  private resolveModelProvider(modelId: string): string {
    return this.utilsService.resolveModelProvider(modelId);
  }
  private async deductDramaCredits(
    memberId: number | undefined,
    modelId: string,
    taskId: string,
    taskType: string,
  ): Promise<void> {
    return this.utilsService.deductCredits(
      memberId,
      modelId,
      taskId,
      taskType,
      'CharactersController',
    );
  }

  @Post(':id/avatar')
  @ApiOperation({
    summary: '生成角色头像',
    description: '为指定角色生成头像图片',
  })
  @ApiResponse({
    status: 200,
    description: '成功生成头像',
    type: GenerateAvatarResponse,
  })
  async generateAvatar(
    @Param('id') id: string,
    @Body() body: GenerateAvatarRequest,
    @CurrentUser('id') memberId: number,
  ): Promise<GenerateAvatarResponse> {
    if (body.preview) {
      const modelId =
        body.model ||
        this.modelMetadataService.getDefaultModelId('image') ||
        '';
      const preview = this.imageProcessingService.buildPreview(modelId, {
        prompt: body.avatarPrompt || '',
        // 预览必须与真实提交同口径：档位一致 ⇒ 尺寸一致、厂商预览 body 一致
        width: body.width || imageResolutionLongSide(body.resolution) || 2048,
        height: body.height || imageResolutionLongSide(body.resolution) || 2048,
        numImages: 1,
        resolution: body.resolution,
      });
      return {
        success: true,
        data: {
          preview: {
            local: {
              endpoint: '/api/creator/character/:id/avatar',
              body: {
                avatarPrompt: body.avatarPrompt,
                model: body.model,
                globalPrompt: body.globalPrompt,
                width: body.width,
                height: body.height,
              },
            },
            remote: preview,
            apiDocUrl: this.modelMetadataService.getApiDocUrl(modelId),
          },
        },
      } as any;
    }

    // 异步模式
    if (body.async) {
      if (!this.aiQueue) {
        return this.charactersService.generateAvatar(
          id,
          body,
          memberId,
          body.projectId,
        );
      }
      const modelId = body.model || this.getDefaultImageModelId();
      const job = await this.aiQueue.add(
        'generate-avatar',
        {
          memberId,
          credits: {
            provider: this.resolveModelProvider(modelId),
            variantId: modelId,
            taskType: 'drama-avatar',
          },
          projectType: 'drama',
          projectId: body.projectId,
          characterId: id,
          avatarPrompt: body.avatarPrompt,
          referenceAvatarUrl: body.referenceAvatarUrl,
          model: body.model,
          globalPrompt: body.globalPrompt,
          // 画风提示词：异步队列载荷必须显式透传（出队重建 body 时不会自动带上）
          styleHint: body.styleHint,
          // 画风素材子分类系统提示词（头像段）：同样必须显式透传，否则异步出图缺着重点约束
          styleSystemPrompt: body.styleSystemPrompt,
          // 交付分辨率档位：同样必须显式透传，否则出队后 4K 档丢失、回落默认档
          resolution: body.resolution,
          width: body.width,
          height: body.height,
        },
        { jobId: randomUUID() },
      );

      // 异步模式：job 创建后立即扣减积分
      if (memberId) {
        try {
          await this.costPolicy.deduct({
            userId: memberId,
            provider: this.resolveModelProvider(modelId),
            variantId: modelId,
            taskId: String(job.id),
            taskType: 'drama-avatar',
          });
        } catch (creditError: any) {
          try {
            await job.remove();
          } catch {
            /* ignore removal failure */
          }
          throw new HttpException(
            creditError.message || '积分不足',
            HttpStatus.BAD_REQUEST,
          );
        }
      }

      return {
        success: true,
        data: { jobId: job.id, status: 'queued' },
      } as any;
    }

    const result = await this.charactersService.generateAvatar(
      id,
      body,
      memberId,
      body.projectId,
    );

    // 同步模式：业务成功后扣减积分
    const modelId = body.model || this.getDefaultImageModelId();
    await this.deductDramaCredits(
      memberId,
      modelId,
      `drama-avatar-${Date.now()}`,
      'drama-avatar',
    );

    return result;
  }

  @Post(':id/views')
  @ApiOperation({
    summary: '生成角色全身照',
    description: '使用参考头像生成1张人物三视图设定图',
  })
  @ApiResponse({
    status: 200,
    description: '成功生成全身照',
    type: GenerateViewsResponse,
  })
  async generateViews(
    @Param('id') id: string,
    @Body() body: GenerateViewsRequest,
    @CurrentUser('id') memberId: number,
  ): Promise<GenerateViewsResponse> {
    if (body.preview) {
      const modelId =
        body.model ||
        this.modelMetadataService.getDefaultModelId('image') ||
        '';
      // 规格单点：预览与真实生成共用 service 的 prompt/参考图构造，
      // 避免预览面板显示的请求与实际生成请求漂移
      const spec = this.charactersService.buildViewsGenerationSpec(body);
      const preview = this.imageProcessingService.buildPreview(modelId, {
        prompt: spec.prompt,
        aspectRatio: spec.aspectRatio,
        numImages: 1,
        referenceImages: spec.referenceImages,
      });
      return {
        success: true,
        data: {
          preview: {
            local: {
              endpoint: '/api/creator/character/:id/views',
              body: {
                model: body.model,
                referenceAvatarUrl: body.referenceAvatarUrl,
                globalPrompt: body.globalPrompt,
                imagePrompt: body.imagePrompt,
                aspectRatio: body.aspectRatio,
              },
            },
            remote: preview,
            apiDocUrl: this.modelMetadataService.getApiDocUrl(modelId),
          },
        },
      } as any;
    }

    // 异步模式
    if (body.async) {
      if (!this.aiQueue) {
        return this.charactersService.generateViews(
          id,
          body,
          memberId,
          body.projectId,
        );
      }
      const modelId = body.model || this.getDefaultImageModelId();
      const job = await this.aiQueue.add(
        'generate-views',
        {
          memberId,
          credits: {
            provider: this.resolveModelProvider(modelId),
            variantId: modelId,
            taskType: 'drama-views',
          },
          projectType: 'drama',
          projectId: body.projectId,
          characterId: id,
          model: body.model,
          referenceAvatarUrl: body.referenceAvatarUrl,
          globalPrompt: body.globalPrompt,
          // 画风提示词：异步队列载荷必须显式透传（出队重建 body 时不会自动带上）
          styleHint: body.styleHint,
          // 画风素材子分类系统提示词（形象照多视图段）
          styleSystemPrompt: body.styleSystemPrompt,
          imagePrompt: body.imagePrompt,
          aspectRatio: body.aspectRatio,
          // 交付分辨率档位：异步队列载荷必须显式透传（出队重建 body 时不会自动带上）
          resolution: body.resolution,
          // 角色设定图版式（avatar_expressions）：同样必须显式透传
          sheetLayout: body.sheetLayout,
        },
        { jobId: randomUUID() },
      );

      // 异步模式：job 创建后立即扣减积分
      if (memberId) {
        try {
          await this.costPolicy.deduct({
            userId: memberId,
            provider: this.resolveModelProvider(modelId),
            variantId: modelId,
            taskId: String(job.id),
            taskType: 'drama-views',
          });
        } catch (creditError: any) {
          try {
            await job.remove();
          } catch {
            /* ignore removal failure */
          }
          throw new HttpException(
            creditError.message || '积分不足',
            HttpStatus.BAD_REQUEST,
          );
        }
      }

      return {
        success: true,
        data: { jobId: job.id, status: 'queued' },
      } as any;
    }

    const result = await this.charactersService.generateViews(
      id,
      body,
      memberId,
      body.projectId,
    );

    // 同步模式：业务成功后扣减积分
    const modelId = body.model || this.getDefaultImageModelId();
    await this.deductDramaCredits(
      memberId,
      modelId,
      `drama-views-${Date.now()}`,
      'drama-views',
    );

    return result;
  }

  @Post(':characterId/fullbody/:index')
  @ApiOperation({
    summary: '重新生成单个全身照',
    description: '重新生成指定角色的全身照（index: 0）',
  })
  @ApiResponse({
    status: 200,
    description: '成功重新生成全身照',
    type: RegenerateViewResponse,
  })
  async regenerateView(
    @Param('characterId') characterId: string,
    @Param('index') index: string,
    @Body() body: RegenerateViewRequest,
    @CurrentUser('id') memberId: number,
  ): Promise<RegenerateViewResponse> {
    if (body.preview) {
      const modelId =
        body.model ||
        this.modelMetadataService.getDefaultModelId('image') ||
        '';
      // 规格单点：预览与真实生成共用 service 的 prompt/参考图构造
      const spec = this.charactersService.buildRegenerateGenerationSpec(
        body,
        parseInt(index, 10) || 0,
      );
      const preview = this.imageProcessingService.buildPreview(modelId, {
        prompt: spec.prompt,
        aspectRatio: spec.aspectRatio,
        numImages: 1,
      });
      return {
        success: true,
        data: {
          preview: {
            local: {
              endpoint: '/api/creator/character/:characterId/fullbody/:index',
              body: {
                index: body.index,
                model: body.model,
                globalPrompt: body.globalPrompt,
                aspectRatio: body.aspectRatio,
              },
            },
            remote: preview,
            apiDocUrl: this.modelMetadataService.getApiDocUrl(modelId),
          },
        },
      } as any;
    }

    // 异步模式
    if (body.async) {
      if (!this.aiQueue) {
        return this.charactersService.regenerateView(
          characterId,
          index,
          body,
          memberId,
          body.projectId,
        );
      }
      const modelId = body.model || this.getDefaultImageModelId();
      const job = await this.aiQueue.add(
        'regenerate-view',
        {
          memberId,
          credits: {
            provider: this.resolveModelProvider(modelId),
            variantId: modelId,
            taskType: 'drama-regenerate-view',
          },
          projectType: 'drama',
          projectId: body.projectId,
          characterId,
          index,
          model: body.model,
          globalPrompt: body.globalPrompt,
          // ⚠️ 画风锚必须随任务入队透传（2026-11-21 复审 M2）：
          //   漏一处 ⇒ 异步路径的出图仍回落写实模板 ⇒ 动漫项目重生成出真人。
          styleHint: body.styleHint,
          // 画风素材子分类系统提示词（形象照多视图段）：与 styleHint 同理必须随任务入队
          styleSystemPrompt: body.styleSystemPrompt,
          imagePrompt: body.imagePrompt,
          aspectRatio: body.aspectRatio,
          // 交付分辨率档位：异步队列载荷必须显式透传（出队重建 body 时不会自动带上）
          resolution: body.resolution,
          // 设定图版式 + 参考头像（新版式重新生成的左栏头像复现来源）：必须显式透传
          referenceAvatarUrl: body.referenceAvatarUrl,
          sheetLayout: body.sheetLayout,
        },
        { jobId: randomUUID() },
      );

      // 异步模式：job 创建后立即扣减积分
      if (memberId) {
        try {
          await this.costPolicy.deduct({
            userId: memberId,
            provider: this.resolveModelProvider(modelId),
            variantId: modelId,
            taskId: String(job.id),
            taskType: 'drama-regenerate-view',
          });
        } catch (creditError: any) {
          try {
            await job.remove();
          } catch {
            /* ignore removal failure */
          }
          throw new HttpException(
            creditError.message || '积分不足',
            HttpStatus.BAD_REQUEST,
          );
        }
      }

      return {
        success: true,
        data: { jobId: job.id, status: 'queued' },
      } as any;
    }

    const result = await this.charactersService.regenerateView(
      characterId,
      index,
      body,
      memberId,
      body.projectId,
    );

    // 同步模式：业务成功后扣减积分
    const modelId = body.model || this.getDefaultImageModelId();
    await this.deductDramaCredits(
      memberId,
      modelId,
      `drama-regenerate-view-${Date.now()}`,
      'drama-regenerate-view',
    );

    return result;
  }

  @Post(':id/expand-view')
  @ApiOperation({
    summary: '基于三视图扩图',
    description: '使用当前三视图作为参考图，生成扩图后的新全身照',
  })
  @ApiResponse({
    status: 200,
    description: '成功扩图',
    type: ExpandViewResponse,
  })
  async expandView(
    @Param('id') id: string,
    @Body() body: ExpandViewRequest,
    @Req() req: Request,
    @CurrentUser('id') memberId: number,
  ): Promise<ExpandViewResponse> {
    if (body.preview) {
      const modelId =
        body.model ||
        this.modelMetadataService.getDefaultModelId('image') ||
        '';
      const preview = this.imageProcessingService.buildPreview(modelId, {
        prompt: body.expandPrompt || '',
        aspectRatio: body.aspectRatio,
        numImages: 1,
        referenceImage: body.referenceImageUrl,
      });
      return {
        success: true,
        data: {
          preview: {
            local: {
              endpoint: '/api/creator/character/:id/expand-view',
              body: {
                model: body.model,
                referenceImageUrl: body.referenceImageUrl,
                globalPrompt: body.globalPrompt,
                expandPrompt: body.expandPrompt,
                aspectRatio: body.aspectRatio,
              },
            },
            remote: preview,
            apiDocUrl: this.modelMetadataService.getApiDocUrl(modelId),
          },
        },
      } as any;
    }

    // 异步模式
    if (body.async) {
      if (!this.aiQueue) {
        return this.charactersService.expandView(id, body, req);
      }
      const modelId = body.model || this.getDefaultImageModelId();
      const protocol =
        (req.headers['x-forwarded-proto'] as string) || req.protocol;
      const host =
        (req.headers['x-forwarded-host'] as string) || req.get('host');
      const baseUrl = `${protocol}://${host}`;
      const job = await this.aiQueue.add(
        'expand-view',
        {
          memberId,
          credits: {
            provider: this.resolveModelProvider(modelId),
            variantId: modelId,
            taskType: 'drama-expand-view',
          },
          projectType: 'drama',
          projectId: body.projectId,
          characterId: id,
          model: body.model,
          referenceImageUrl: body.referenceImageUrl,
          globalPrompt: body.globalPrompt,
          expandPrompt: body.expandPrompt,
          aspectRatio: body.aspectRatio,
          baseUrl,
        },
        { jobId: randomUUID() },
      );

      // 异步模式：job 创建后立即扣减积分
      if (memberId) {
        try {
          await this.costPolicy.deduct({
            userId: memberId,
            provider: this.resolveModelProvider(modelId),
            variantId: modelId,
            taskId: String(job.id),
            taskType: 'drama-expand-view',
          });
        } catch (creditError: any) {
          try {
            await job.remove();
          } catch {
            /* ignore removal failure */
          }
          throw new HttpException(
            creditError.message || '积分不足',
            HttpStatus.BAD_REQUEST,
          );
        }
      }

      return {
        success: true,
        data: { jobId: job.id, status: 'queued' },
      } as any;
    }

    const result = await this.charactersService.expandView(id, body, req);

    // 同步模式：业务成功后扣减积分
    const modelId = body.model || this.getDefaultImageModelId();
    await this.deductDramaCredits(
      memberId,
      modelId,
      `drama-expand-view-${Date.now()}`,
      'drama-expand-view',
    );

    return result;
  }

  @Post(':id/portrait')
  @ApiOperation({
    summary: '生成短剧角色形象图',
    description: '基于角色头像参考图生成白底形象照，专用于短剧即时创作',
  })
  @ApiResponse({
    status: 200,
    description: '成功生成形象图',
    type: GenerateCharacterPortraitResponse,
  })
  async generatePortrait(
    @Param('id') id: string,
    @Body() body: GenerateCharacterPortraitRequest,
    @CurrentUser('id') memberId: number,
  ): Promise<GenerateCharacterPortraitResponse> {
    if (body.preview) {
      const modelId =
        body.model ||
        this.modelMetadataService.getDefaultModelId('image') ||
        '';
      // 规格单点：预览与真实生成共用 service 的 prompt/参考图/尺寸构造
      const spec = this.charactersService.buildPortraitGenerationSpec(body);
      const preview = this.imageProcessingService.buildPreview(modelId, {
        prompt: spec.prompt,
        aspectRatio: spec.aspectRatio,
        width: spec.width,
        height: spec.height,
        numImages: body.count || 1,
        referenceImages: spec.referenceImages,
        // 交付档位：与真实提交同口径（否则预览显示 2K、实际提交 4K）
        resolution: spec.resolution,
        parameters: {
          steps: 30,
          cfgScale: 7.5,
        },
      });
      return {
        success: true,
        data: {
          preview: {
            local: {
              endpoint: '/api/creator/character/:id/portrait',
              body: {
                avatarUrl: body.avatarUrl,
                portraitPrompt: body.portraitPrompt,
                model: body.model,
                count: body.count,
                aspectRatio: body.aspectRatio,
                globalPrompt: body.globalPrompt,
              },
            },
            remote: preview,
            apiDocUrl: this.modelMetadataService.getApiDocUrl(modelId),
          },
        },
      } as any;
    }

    // 异步模式
    if (body.async) {
      if (!this.aiQueue) {
        return this.charactersService.generatePortrait(
          id,
          body,
          memberId,
          body.projectId,
        );
      }
      const modelId = body.model || this.getDefaultImageModelId();
      const job = await this.aiQueue.add(
        'generate-portrait',
        {
          memberId,
          credits: {
            provider: this.resolveModelProvider(modelId),
            variantId: modelId,
            taskType: 'drama-portrait',
          },
          projectType: 'drama',
          projectId: body.projectId,
          characterId: id,
          avatarUrl: body.avatarUrl,
          portraitPrompt: body.portraitPrompt,
          model: body.model,
          count: body.count,
          aspectRatio: body.aspectRatio,
          globalPrompt: body.globalPrompt,
          // 画风提示词：异步队列载荷必须显式透传（出队重建 body 时不会自动带上）
          styleHint: body.styleHint,
          // 画风素材子分类系统提示词（形象照多视图段）
          styleSystemPrompt: body.styleSystemPrompt,
          // 交付分辨率档位：同样必须显式透传，否则出队后 4K 档丢失、回落默认档
          resolution: body.resolution,
          // 角色设定图版式（avatar_expressions）：同样必须显式透传
          sheetLayout: body.sheetLayout,
        },
        { jobId: randomUUID() },
      );

      // 异步模式：job 创建后立即扣减积分
      if (memberId) {
        try {
          await this.costPolicy.deduct({
            userId: memberId,
            provider: this.resolveModelProvider(modelId),
            variantId: modelId,
            taskId: String(job.id),
            taskType: 'drama-portrait',
          });
        } catch (creditError: any) {
          try {
            await job.remove();
          } catch {
            /* ignore removal failure */
          }
          throw new HttpException(
            creditError.message || '积分不足',
            HttpStatus.BAD_REQUEST,
          );
        }
      }

      return {
        success: true,
        data: { jobId: job.id, status: 'queued' },
      } as any;
    }

    const result = await this.charactersService.generatePortrait(
      id,
      body,
      memberId,
      body.projectId,
    );

    // 同步模式：业务成功后扣减积分
    const modelId = body.model || this.getDefaultImageModelId();
    await this.deductDramaCredits(
      memberId,
      modelId,
      `drama-portrait-${Date.now()}`,
      'drama-portrait',
    );

    return result;
  }

  @Get('sheet-ref-enabled')
  @ApiOperation({
    summary: '获取角色设定图参考模式开关',
    description:
      '读取后端 env CHARACTER_SHEET_REF（默认关闭）。开启后：出图侧接受 sheetLayout=avatar_expressions' +
      '（头像+四格表情+三视图新版式），且前端对该类设定图在全能参考/首尾帧只提交 1 张（免交头像）。',
  })
  @ApiResponse({ status: 200, description: '成功返回开关状态' })
  getSheetRefEnabled() {
    return {
      success: true,
      data: { enabled: this.charactersService.isCharacterSheetRefEnabled() },
    };
  }

  @Get('presets/avatar')
  @ApiOperation({
    summary: '获取短剧角色头像预设选项',
    description: '获取短剧角色头像生成预设选项JSON',
  })
  @ApiResponse({ status: 200, description: '成功返回预设数据' })
  async getAvatarPresets() {
    const distPath = path.join(
      process.cwd(),
      'dist',
      'assets',
      'presets',
      'drama',
      'drama-avatar-options.json',
    );
    const srcPath = path.join(
      process.cwd(),
      'src',
      'assets',
      'presets',
      'drama',
      'drama-avatar-options.json',
    );
    const filePath = fsSync.existsSync(distPath) ? distPath : srcPath;
    try {
      const content = await fs.readFile(filePath, 'utf-8');
      return {
        success: true,
        data: JSON.parse(content),
      };
    } catch {
      throw new NotFoundException('预设文件不存在: drama-avatar-options.json');
    }
  }
}
