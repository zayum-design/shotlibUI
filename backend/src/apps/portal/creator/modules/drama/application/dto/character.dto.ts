import { ApiProperty } from '@nestjs/swagger';
import {
  IsString,
  IsOptional,
  IsArray,
  IsNumber,
  IsBoolean,
  ValidateNested,
  IsNotEmpty,
  IsIn,
} from 'class-validator';

/**
 * 角色设定图版式（2026-11-27，可选）。
 *
 * `avatar_expressions` = 新版式人物设定图：左栏为参考头像（占左栏高度二分之一）
 * 与 2×2 四格表情（各带中文表情名标注），右栏为正面/侧面/背面三个全身视图
 * （脸部透明挖空透出背景）。由后端 env `CHARACTER_SHEET_REF` 总闸控制（经
 * GET /api/creator/character/sheet-ref-enabled 下发前端）是否携带；
 * 不传或后端无参考头像时保持经典三视图版式，提示词逐字节不变。
 */
export const CHARACTER_SHEET_LAYOUT_AVATAR_EXPRESSIONS = 'avatar_expressions';
import { Type } from 'class-transformer';

export class GenerateAvatarRequest {
  @ApiProperty({
    example: '年轻女性面部特写，清晨柔光，正面视角，高质量摄影',
    description: '头像生成提示词',
  })
  @IsString()
  avatarPrompt: string;

  @ApiProperty({
    example: 'https://example.com/avatar.png',
    description:
      '参考头像URL（可选）。传入后头像生成走图生图，用于保持与主头像的面部一致性（如生成年龄变体头像）',
    required: false,
  })
  @IsString()
  @IsOptional()
  referenceAvatarUrl?: string;

  @ApiProperty({
    example: 'SDXL',
    description: '使用的图片模型',
    required: false,
  })
  @IsString()
  @IsOptional()
  model?: string;

  @ApiProperty({
    example: '现代写实人物，现代都市装束，现代建筑，精英面孔，写实风格',
    description: '故事全局风格提示词，用于保持整体风格一致',
    required: false,
  })
  /** 2026-11-27 退役：后端不再拼入提示词（时代词由分解写在提示词里），仅兼容保留 */
  @IsString()
  @IsOptional()
  globalPrompt?: string;

  @ApiProperty({
    example: '三渲二卡通渲染（cel-shading），MAPPA风格，块面明暗，干净轮廓线',
    description:
      '画风提示词（step1 所选画风的 promptHint，纯风格词，不含场景/装束）。' +
      '与 globalPrompt 分开传：globalPrompt 含时代/场景/氛围词，拼进纯白背景角色图会污染画面；' +
      '但画风 hint 正是角色图缺失的风格锚——此前它随 globalPrompt 一起被丢弃，' +
      '导致头像/全身照/形象照只拿到通用模板段，出图与所选画风无关',
    required: false,
  })
  @ApiProperty({
    example: '正面面部特写，必须纯白背景…超高清 4K 画质…',
    description: '构图规则骨架的项目级覆盖（三层可编辑架构第①层）：对应本素材类型的骨架全文。空/不传 = 用系统默认骨架（中性段，零画风词）；画风由剧本分解阶段写入提示词，不再由系统注入（2026-11-27 架构改造）',
    required: false,
  })
  @IsString()
  @IsOptional()
  compositionPrompt?: string;

  /** 2026-11-27 退役：画风已改为剧本分解时写入提示词字段，后端不再消费（仅兼容保留防旧前端 400） */
  @IsString()
  @IsOptional()
  styleHint?: string;

  @ApiProperty({
    example: '头像子类的画风落地要求：画面只呈现头部与肩颈的正面特写，纯白或纯浅灰无缝背景…',
    description:
      '画风素材子分类系统提示词（由后端 GET /api/creator/script/art-style-hints 派生，' +
      '头像/形象照多视图/场景/道具 四段互不干扰，各有各的着重点）。' +
      '与 styleHint 分开传：styleHint 是画风通用风格词，且参与渲染方式判定' +
      '（detectRenderKind），必须保持"单画风"语义；styleSystemPrompt 只承载' +
      '该素材子分类的着重点与硬约束，不参与判定。' +
      '不传时后端提示词逐字节不变（joinPromptParts 过滤空段）',
    required: false,
  })
  /** 2026-11-27 退役：画风已改为剧本分解时写入提示词字段，后端不再消费（仅兼容保留） */
  @IsString()
  @IsOptional()
  styleSystemPrompt?: string;

  @ApiProperty({
    example: '年轻女性，长发，穿着白色连衣裙，站在花园里',
    description: '全身照生成提示词',
    required: false,
  })
  @IsString()
  @IsOptional()
  imagePrompt?: string;

  @ApiProperty({ example: 2560, description: '图片宽度', required: false })
  @IsNumber()
  @IsOptional()
  width?: number;

  @ApiProperty({ example: 1440, description: '图片高度', required: false })
  @IsNumber()
  @IsOptional()
  height?: number;

  @ApiProperty({
    example: '16:9',
    description:
      '画面比例（业务语义，如 16:9/9:16/1:1/21:9）。厂商层据此解析 size',
    required: false,
  })
  @IsString()
  @IsOptional()
  aspectRatio?: string;

  @ApiProperty({
    example: '4k',
    description:
      '交付分辨率档位（业务语义 1k/2k/4k）。厂商按各自 model.json 的能力声明出图：' +
      '支持 4K 的出 4K，不支持的自动降级到自身最高档。不传则走厂商默认档',
    required: false,
  })
  @IsString()
  @IsOptional()
  resolution?: string;

  @ApiProperty({
    example: false,
    description: '是否仅返回预览信息',
    required: false,
  })
  @IsOptional()
  @IsBoolean()
  preview?: boolean;

  @ApiProperty({
    example: false,
    description: '是否异步执行（返回 jobId）',
    required: false,
  })
  @IsOptional()
  @IsBoolean()
  async?: boolean;

  @ApiProperty({
    example: 1,
    description: '分集序号（用于按分集隔离图片资产）',
    required: false,
  })
  @IsNumber()
  @IsOptional()
  episodeNumber?: number;

  @ApiProperty({
    example: 'a1b2c3d4',
    description: '项目ID（用于AI资产目录隔离）',
    required: false,
  })
  @IsString()
  @IsOptional()
  projectId?: string;

  @ApiProperty({
    example: 'a1b2c3d4-...',
    description:
      '要覆盖的旧图片资产 ID（重新生成头像时传入）：新图覆盖写回同一存储地址，复用旧 assetId',
    required: false,
  })
  @IsString()
  @IsOptional()
  overwriteAssetId?: string;
}

export class GenerateAvatarResponse {
  @ApiProperty({ example: true, description: '请求是否成功' })
  success: boolean;

  @ApiProperty({
    example: {
      avatarUrls: [
        'https://picsum.photos/seed/1234/400/400',
        'https://picsum.photos/seed/5678/400/400',
      ],
    },
    description: '生成的头像图片URL列表',
    type: Object,
  })
  data: {
    avatarUrls: string[];
    avatarAssetIds?: string[];
  };
}

export class ViewConfig {
  @ApiProperty({
    example: 'fullbody',
    description: '视图类型（已废弃，保留兼容性）',
  })
  @IsString()
  @IsOptional()
  type?: string;

  @ApiProperty({
    example: '全身照提示词',
    description: '视图生成提示词（已废弃，保留兼容性）',
  })
  @IsString()
  @IsOptional()
  prompt?: string;
}

export class GenerateViewsRequest {
  @ApiProperty({
    example: [],
    description: '视图生成配置（已废弃，保留兼容性）',
    type: ViewConfig,
    isArray: true,
    required: false,
  })
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => ViewConfig)
  @IsOptional()
  views?: ViewConfig[];

  @ApiProperty({
    example: 'SDXL',
    description: '使用的图片模型',
    required: false,
  })
  @IsString()
  @IsOptional()
  model?: string;

  @ApiProperty({
    example: 'https://example.com/avatar.jpg',
    description: '参考头像图片URL',
    required: false,
  })
  @IsString()
  @IsOptional()
  referenceAvatarUrl?: string;

  @ApiProperty({
    example: '现代写实人物，现代都市装束，现代建筑，精英面孔，写实风格',
    description: '故事全局风格提示词，用于保持整体风格一致',
    required: false,
  })
  /** 2026-11-27 退役：后端不再拼入提示词（时代词由分解写在提示词里），仅兼容保留 */
  @IsString()
  @IsOptional()
  globalPrompt?: string;

  @ApiProperty({
    example: '三渲二卡通渲染（cel-shading），MAPPA风格，块面明暗，干净轮廓线',
    description:
      '画风提示词（step1 所选画风的 promptHint，纯风格词，不含场景/装束）。' +
      '与 globalPrompt 分开传：globalPrompt 含时代/场景/氛围词，拼进纯白背景角色图会污染画面；' +
      '但画风 hint 正是角色图缺失的风格锚——此前它随 globalPrompt 一起被丢弃，' +
      '导致头像/全身照/形象照只拿到通用模板段，出图与所选画风无关',
    required: false,
  })
  @ApiProperty({
    example: '正面面部特写，必须纯白背景…超高清 4K 画质…',
    description: '构图规则骨架的项目级覆盖（三层可编辑架构第①层）：对应本素材类型的骨架全文。空/不传 = 用系统默认骨架（中性段，零画风词）；画风由剧本分解阶段写入提示词，不再由系统注入（2026-11-27 架构改造）',
    required: false,
  })
  @IsString()
  @IsOptional()
  compositionPrompt?: string;

  /** 2026-11-27 退役：画风已改为剧本分解时写入提示词字段，后端不再消费（仅兼容保留防旧前端 400） */
  @IsString()
  @IsOptional()
  styleHint?: string;

  @ApiProperty({
    example: '头像子类的画风落地要求：画面只呈现头部与肩颈的正面特写，纯白或纯浅灰无缝背景…',
    description:
      '画风素材子分类系统提示词（由后端 GET /api/creator/script/art-style-hints 派生，' +
      '头像/形象照多视图/场景/道具 四段互不干扰，各有各的着重点）。' +
      '与 styleHint 分开传：styleHint 是画风通用风格词，且参与渲染方式判定' +
      '（detectRenderKind），必须保持"单画风"语义；styleSystemPrompt 只承载' +
      '该素材子分类的着重点与硬约束，不参与判定。' +
      '不传时后端提示词逐字节不变（joinPromptParts 过滤空段）',
    required: false,
  })
  /** 2026-11-27 退役：画风已改为剧本分解时写入提示词字段，后端不再消费（仅兼容保留） */
  @IsString()
  @IsOptional()
  styleSystemPrompt?: string;

  @ApiProperty({
    example: '年轻女性，长发，穿着白色连衣裙，站在花园里',
    description: '全身照生成提示词',
    required: false,
  })
  @IsString()
  @IsOptional()
  imagePrompt?: string;

  @ApiProperty({ example: 2560, description: '图片宽度', required: false })
  @IsNumber()
  @IsOptional()
  width?: number;

  @ApiProperty({ example: 1440, description: '图片高度', required: false })
  @IsNumber()
  @IsOptional()
  height?: number;

  @ApiProperty({
    example: '16:9',
    description:
      '画面比例（业务语义，如 16:9/9:16/1:1/21:9）。厂商层据此解析 size',
    required: false,
  })
  @IsString()
  @IsOptional()
  aspectRatio?: string;
  /** 交付分辨率档位（业务语义 2k/4k）：厂商按能力声明出图，不支持的自动降级 */
  @IsString()
  @IsOptional()
  resolution?: string;

  @ApiProperty({
    example: false,
    description: '是否仅返回预览信息',
    required: false,
  })
  @IsOptional()
  @IsBoolean()
  preview?: boolean;

  @ApiProperty({
    example: false,
    description: '是否异步执行（返回 jobId）',
    required: false,
  })
  @IsOptional()
  @IsBoolean()
  async?: boolean;

  @ApiProperty({
    example: 1,
    description: '分集序号（用于按分集隔离图片资产）',
    required: false,
  })
  @IsNumber()
  @IsOptional()
  episodeNumber?: number;

  @ApiProperty({
    example: 'a1b2c3d4',
    description: '项目ID（用于AI资产目录隔离）',
    required: false,
  })
  @IsString()
  @IsOptional()
  projectId?: string;

  /**
   * 角色设定图版式（可选）：avatar_expressions = 头像+四格表情+三视图新版式。
   * 有参考头像时生效；无参考头像（纯文生图模型）自动回退经典三视图版式。
   */
  @ApiProperty({
    example: 'avatar_expressions',
    description:
      '角色设定图版式（可选）。avatar_expressions = 左栏头像与四格表情 + 右栏三视图（脸部透明挖空）',
    required: false,
    enum: [CHARACTER_SHEET_LAYOUT_AVATAR_EXPRESSIONS],
  })
  @IsString()
  @IsOptional()
  @IsIn([CHARACTER_SHEET_LAYOUT_AVATAR_EXPRESSIONS])
  sheetLayout?: string;
}

export class GenerateViewsResponse {
  @ApiProperty({ example: true, description: '请求是否成功' })
  success: boolean;

  @ApiProperty({
    example: {
      fullBodyUrls: [
        'https://picsum.photos/seed/body1/400/400',
        'https://picsum.photos/seed/body2/400/400',
        'https://picsum.photos/seed/body3/400/400',
        'https://picsum.photos/seed/body4/400/400',
      ],
    },
    description: '生成的4张全身照URL（每张包含4视角）',
    type: Object,
  })
  data: {
    fullBodyUrls: string[];
    fullBodyAssetIds?: string[];
    /** 实际产出的设定图版式（avatar_expressions）：仅新版式生效时返回，前端据此打标记 */
    sheetLayout?: string;
  };
}

export class RegenerateViewRequest {
  @ApiProperty({
    example: '全身照提示词',
    description: '视图生成提示词（已废弃）',
    required: false,
  })
  @IsString()
  @IsOptional()
  prompt?: string;

  @ApiProperty({
    example: 'SDXL',
    description: '使用的图片模型',
    required: false,
  })
  @IsString()
  @IsOptional()
  model?: string;

  @ApiProperty({
    example: 0,
    description: '要重新生成的全身照索引(0-3)',
    required: false,
  })
  @IsOptional()
  index?: number;

  @ApiProperty({
    example: '年轻女性，长发，穿着白色连衣裙，站在花园里',
    description: '全身照生成提示词',
    required: false,
  })
  @IsString()
  @IsOptional()
  imagePrompt?: string;

  @ApiProperty({
    example: '现代写实人物，现代都市装束，现代建筑，精英面孔，写实风格',
    description: '故事全局风格提示词，用于保持整体风格一致',
    required: false,
  })
  /** 2026-11-27 退役：后端不再拼入提示词（时代词由分解写在提示词里），仅兼容保留 */
  @IsString()
  @IsOptional()
  globalPrompt?: string;

  @ApiProperty({
    example: 'MAPPA风格，三渲二，块面明暗，赛璐璐平涂',
    description:
      '画风提示词（step1 选定的画风锚，纯风格词）。用于渲染方式判定（动漫/写实）与提示词置尾',
    required: false,
  })
  @ApiProperty({
    example: '正面面部特写，必须纯白背景…超高清 4K 画质…',
    description: '构图规则骨架的项目级覆盖（三层可编辑架构第①层）：对应本素材类型的骨架全文。空/不传 = 用系统默认骨架（中性段，零画风词）；画风由剧本分解阶段写入提示词，不再由系统注入（2026-11-27 架构改造）',
    required: false,
  })
  @IsString()
  @IsOptional()
  compositionPrompt?: string;

  /** 2026-11-27 退役：画风已改为剧本分解时写入提示词字段，后端不再消费（仅兼容保留防旧前端 400） */
  @IsString()
  @IsOptional()
  styleHint?: string;

  @ApiProperty({
    example: '形象照与多视图子类的画风落地要求：画面为纯白背景的人物全身设定图…',
    description:
      '画风素材子分类系统提示词（由后端 GET /api/creator/script/art-style-hints 派生，' +
      '头像/形象照多视图/场景/道具 四段互不干扰，各有各的着重点）。' +
      '与 styleHint 分开传：styleHint 是画风通用风格词，且参与渲染方式判定' +
      '（detectRenderKind），必须保持"单画风"语义；styleSystemPrompt 只承载' +
      '该素材子分类的着重点与硬约束，不参与判定。' +
      '不传时后端提示词逐字节不变（joinPromptParts 过滤空段）',
    required: false,
  })
  /** 2026-11-27 退役：画风已改为剧本分解时写入提示词字段，后端不再消费（仅兼容保留） */
  @IsString()
  @IsOptional()
  styleSystemPrompt?: string;

  @ApiProperty({ example: 2560, description: '图片宽度', required: false })
  @IsNumber()
  @IsOptional()
  width?: number;

  @ApiProperty({ example: 1440, description: '图片高度', required: false })
  @IsNumber()
  @IsOptional()
  height?: number;

  @ApiProperty({
    example: '16:9',
    description:
      '画面比例（业务语义，如 16:9/9:16/1:1/21:9）。厂商层据此解析 size',
    required: false,
  })
  @IsString()
  @IsOptional()
  aspectRatio?: string;
  /** 交付分辨率档位（业务语义 2k/4k）：厂商按能力声明出图，不支持的自动降级 */
  @IsString()
  @IsOptional()
  resolution?: string;

  @ApiProperty({
    example: false,
    description: '是否仅返回预览信息',
    required: false,
  })
  @IsOptional()
  @IsBoolean()
  preview?: boolean;

  @ApiProperty({
    example: false,
    description: '是否异步执行（返回 jobId）',
    required: false,
  })
  @IsOptional()
  @IsBoolean()
  async?: boolean;

  @ApiProperty({
    example: 1,
    description: '分集序号（用于按分集隔离图片资产）',
    required: false,
  })
  @IsNumber()
  @IsOptional()
  episodeNumber?: number;

  @ApiProperty({
    example: 'a1b2c3d4',
    description: '项目ID（用于AI资产目录隔离）',
    required: false,
  })
  @IsString()
  @IsOptional()
  projectId?: string;

  @ApiProperty({
    example: 'a1b2c3d4-...',
    description:
      '要覆盖的旧图片资产 ID（重新生成全身照/形象照时传入）：新图覆盖写回同一存储地址，复用旧 assetId',
    required: false,
  })
  @IsString()
  @IsOptional()
  overwriteAssetId?: string;

  /**
   * 参考头像 URL（可选，2026-11-27）：重新生成「头像+四格表情+三视图」设定图时
   * 左栏头像需要复现参考头像；不传或模型不支持参考图时回退经典三视图版式。
   */
  @ApiProperty({
    example: 'https://example.com/avatar.png',
    description: '参考头像URL（可选）：设定图版式重新生成时左栏头像的复现来源',
    required: false,
  })
  @IsString()
  @IsOptional()
  referenceAvatarUrl?: string;

  /**
   * 角色设定图版式（可选）：avatar_expressions = 头像+四格表情+三视图新版式。
   * 携带参考头像时生效；否则自动回退经典三视图版式。
   */
  @ApiProperty({
    example: 'avatar_expressions',
    description:
      '角色设定图版式（可选）。avatar_expressions = 左栏头像与四格表情 + 右栏三视图（脸部透明挖空）',
    required: false,
    enum: [CHARACTER_SHEET_LAYOUT_AVATAR_EXPRESSIONS],
  })
  @IsString()
  @IsOptional()
  @IsIn([CHARACTER_SHEET_LAYOUT_AVATAR_EXPRESSIONS])
  sheetLayout?: string;
}

export class RegenerateViewResponse {
  @ApiProperty({ example: true, description: '请求是否成功' })
  success: boolean;

  @ApiProperty({
    example: {
      imageUrl: 'https://picsum.photos/seed/1234/400/400',
      index: 0,
    },
    description: '重新生成的图片URL和索引',
    type: Object,
  })
  data: {
    imageUrl: string;
    imageAssetId?: string;
    index: number;
    /** 实际产出的设定图版式（avatar_expressions）：仅新版式生效时返回，前端据此打标记 */
    sheetLayout?: string;
  };
}

export class ExpandViewRequest {
  @ApiProperty({
    example: 'SDXL',
    description: '使用的图片模型',
    required: false,
  })
  @IsString()
  @IsOptional()
  model?: string;

  @ApiProperty({
    example: 'https://example.com/fullbody.jpg',
    description: '参考的三视图图片URL',
  })
  @IsString()
  referenceImageUrl: string;

  @ApiProperty({
    example: '现代写实人物，现代都市装束，现代建筑，精英面孔，写实风格',
    description: '故事全局风格提示词，用于保持整体风格一致',
    required: false,
  })
  /** 2026-11-27 退役：后端不再拼入提示词（时代词由分解写在提示词里），仅兼容保留 */
  @IsString()
  @IsOptional()
  globalPrompt?: string;

  @ApiProperty({
    example: '基于参考图片进行智能扩图，保持角色一致性',
    description: '自定义扩图提示词，传入后将优先使用此提示词而非默认提示词',
    required: false,
  })
  @IsString()
  @IsOptional()
  expandPrompt?: string;

  @ApiProperty({ example: 2560, description: '图片宽度', required: false })
  @IsNumber()
  @IsOptional()
  width?: number;

  @ApiProperty({ example: 1440, description: '图片高度', required: false })
  @IsNumber()
  @IsOptional()
  height?: number;

  @ApiProperty({
    example: '16:9',
    description:
      '画面比例（业务语义，如 16:9/9:16/1:1/21:9）。厂商层据此解析 size',
    required: false,
  })
  @IsString()
  @IsOptional()
  aspectRatio?: string;

  @ApiProperty({
    example: false,
    description: '是否仅返回预览信息',
    required: false,
  })
  @IsOptional()
  @IsBoolean()
  preview?: boolean;

  @ApiProperty({
    example: false,
    description: '是否异步执行（返回 jobId）',
    required: false,
  })
  @IsOptional()
  @IsBoolean()
  async?: boolean;

  @ApiProperty({
    example: 1,
    description: '分集序号（用于按分集隔离图片资产）',
    required: false,
  })
  @IsNumber()
  @IsOptional()
  episodeNumber?: number;

  @ApiProperty({
    example: 'a1b2c3d4',
    description: '项目ID（用于AI资产目录隔离）',
    required: false,
  })
  @IsString()
  @IsOptional()
  projectId?: string;
}

export class ExpandViewResponse {
  @ApiProperty({ example: true, description: '请求是否成功' })
  success: boolean;

  @ApiProperty({
    example: { imageUrl: 'https://picsum.photos/seed/expand/400/400' },
    description: '扩图后的图片URL',
    type: Object,
  })
  data: {
    imageUrl: string;
    imageAssetId?: string;
  };
}

export class GenerateCharacterPortraitRequest {
  @ApiProperty({
    example: 'https://example.com/avatar.jpg',
    description: '角色头像URL',
  })
  @IsString()
  @IsNotEmpty()
  avatarUrl: string;

  @ApiProperty({
    example: '白底形象照，专业摄影风格',
    description: '形象图生成提示词',
  })
  @IsString()
  @IsNotEmpty()
  portraitPrompt: string;

  @ApiProperty({
    example: 'SDXL',
    description: '使用的图片模型',
    required: false,
  })
  @IsString()
  @IsOptional()
  model?: string;

  @ApiProperty({ example: 1, description: '生成数量', required: false })
  @IsNumber()
  @IsOptional()
  count?: number;

  @ApiProperty({
    example: '现代写实人物，现代都市装束，现代建筑，精英面孔，写实风格',
    description: '故事全局风格提示词，用于保持整体风格一致',
    required: false,
  })
  /** 2026-11-27 退役：后端不再拼入提示词（时代词由分解写在提示词里），仅兼容保留 */
  @IsString()
  @IsOptional()
  globalPrompt?: string;

  @ApiProperty({
    example: '三渲二卡通渲染（cel-shading），MAPPA风格，块面明暗，干净轮廓线',
    description:
      '画风提示词（step1 所选画风的 promptHint，纯风格词，不含场景/装束）。' +
      '与 globalPrompt 分开传：globalPrompt 含时代/场景/氛围词，拼进纯白背景角色图会污染画面；' +
      '但画风 hint 正是角色图缺失的风格锚——此前它随 globalPrompt 一起被丢弃，' +
      '导致头像/全身照/形象照只拿到通用模板段，出图与所选画风无关',
    required: false,
  })
  @ApiProperty({
    example: '正面面部特写，必须纯白背景…超高清 4K 画质…',
    description: '构图规则骨架的项目级覆盖（三层可编辑架构第①层）：对应本素材类型的骨架全文。空/不传 = 用系统默认骨架（中性段，零画风词）；画风由剧本分解阶段写入提示词，不再由系统注入（2026-11-27 架构改造）',
    required: false,
  })
  @IsString()
  @IsOptional()
  compositionPrompt?: string;

  /** 2026-11-27 退役：画风已改为剧本分解时写入提示词字段，后端不再消费（仅兼容保留防旧前端 400） */
  @IsString()
  @IsOptional()
  styleHint?: string;

  @ApiProperty({
    example: '头像子类的画风落地要求：画面只呈现头部与肩颈的正面特写，纯白或纯浅灰无缝背景…',
    description:
      '画风素材子分类系统提示词（由后端 GET /api/creator/script/art-style-hints 派生，' +
      '头像/形象照多视图/场景/道具 四段互不干扰，各有各的着重点）。' +
      '与 styleHint 分开传：styleHint 是画风通用风格词，且参与渲染方式判定' +
      '（detectRenderKind），必须保持"单画风"语义；styleSystemPrompt 只承载' +
      '该素材子分类的着重点与硬约束，不参与判定。' +
      '不传时后端提示词逐字节不变（joinPromptParts 过滤空段）',
    required: false,
  })
  /** 2026-11-27 退役：画风已改为剧本分解时写入提示词字段，后端不再消费（仅兼容保留） */
  @IsString()
  @IsOptional()
  styleSystemPrompt?: string;

  @ApiProperty({ example: '3:4', description: '画面比例', required: false })
  @IsString()
  @IsOptional()
  aspectRatio?: string;

  @ApiProperty({
    example: '4k',
    description:
      '交付分辨率档位（业务语义 1k/2k/4k）。厂商按各自 model.json 的能力声明出图：' +
      '支持 4K 的出 4K，不支持的自动降级到自身最高档。不传则走厂商默认档',
    required: false,
  })
  @IsString()
  @IsOptional()
  resolution?: string;

  @ApiProperty({
    example: false,
    description: '是否仅返回预览信息',
    required: false,
  })
  @IsOptional()
  @IsBoolean()
  preview?: boolean;

  @ApiProperty({
    example: false,
    description: '是否异步执行（返回 jobId）',
    required: false,
  })
  @IsOptional()
  @IsBoolean()
  async?: boolean;

  @ApiProperty({
    example: 1,
    description: '分集序号（用于按分集隔离图片资产）',
    required: false,
  })
  @IsNumber()
  @IsOptional()
  episodeNumber?: number;

  @ApiProperty({
    example: 'a1b2c3d4',
    description: '项目ID（用于AI资产目录隔离）',
    required: false,
  })
  @IsString()
  @IsOptional()
  projectId?: string;

  @ApiProperty({
    example: 'a1b2c3d4-...',
    description:
      '要覆盖的旧图片资产 ID（重新生成形象照时传入）：新图覆盖写回同一存储地址，复用旧 assetId',
    required: false,
  })
  @IsString()
  @IsOptional()
  overwriteAssetId?: string;

  /**
   * 角色设定图版式（可选）：avatar_expressions = 头像+四格表情+三视图新版式。
   * 形象照必带头像参考图，故本版式恒可用；响应回传 portraitSheetLayouts。
   */
  @ApiProperty({
    example: 'avatar_expressions',
    description:
      '角色设定图版式（可选）。avatar_expressions = 左栏头像与四格表情 + 右栏三视图（脸部透明挖空）',
    required: false,
    enum: [CHARACTER_SHEET_LAYOUT_AVATAR_EXPRESSIONS],
  })
  @IsString()
  @IsOptional()
  @IsIn([CHARACTER_SHEET_LAYOUT_AVATAR_EXPRESSIONS])
  sheetLayout?: string;
}

export class GenerateCharacterPortraitResponse {
  @ApiProperty({ example: true, description: '请求是否成功' })
  success: boolean;

  @ApiProperty({
    example: { portraitUrls: ['https://example.com/portrait1.jpg'] },
    description: '生成的形象图URL列表',
    type: Object,
  })
  data: {
    portraitUrls: string[];
    portraitAssetIds?: string[];
    /** 与 portraitUrls 下标对齐的实际产出版式（avatar_expressions）：仅新版式生效时返回 */
    portraitSheetLayouts?: string[];
  };

  @ApiProperty({
    example: '错误信息',
    description: '错误信息',
    required: false,
  })
  message?: string;
}
