import { Injectable } from '@nestjs/common';
import * as fs from 'fs';
import * as path from 'path';

export interface DurationConfig {
  min: number;
  max: number;
  default: number;
  allowAuto: boolean;
}

export interface VariantConfig {
  id: string;
  name: string;
  type: 'text' | 'image' | 'video' | 'music' | 'voice';
  baseUrl: string;
  description?: string;
  enabled: boolean;
  duration?: DurationConfig;
  supports?: Record<string, any>;
  credit_price?: number;
  credit_price_1080p?: number;
  // 按输出分辨率区分的单价（元/秒、积分/秒），存在时优先于 credit_price
  resolution_prices?: Record<
    string,
    { price?: number; credit_price?: number }
  >;
  price?: number;
  priceType?: string;
  apiDocUrl?: string;
  rpm?: number; // 每分钟请求数限制（文档/展示用途）
  concurrent_limit?: number; // 同时运行任务数限制（视频/音乐模型）
  ipm?: number; // 每分钟图片数限制（图片模型）
  record_tokens?: boolean; // 是否记录厂商实际消耗的 tokens
  /**
   * 是否参与「主模型失败后的静默兜底」(默认 true)。
   * false = 该变体不会被 ModelRouter 自动改派(仍可被前端显式选择)。
   * 典型场景:本地推理模型速度特性与云端差异极大,云端失败后静默改派会让用户
   * 遭遇「突然变慢/长时间挂起」的无感知降级——由厂商在各自 model.json 声明。
   */
  fallback?: boolean;
  /**
   * 该变体单次请求的最小时长预算（毫秒），缺省=不设下限。
   * 用途：慢速模型（如本机 oMLX 推理，约 50 token/s）不被调用方的短超时过早掐断。
   * 后端适配器按 max(调用方超时, 本值) 取实际超时下限（沿用 moonshot 的 40 分钟下限惯例）；
   * 前端同步消费同一字段（+余量）作为该模型请求的前端超时上限。
   */
  requestTimeoutMs?: number;
  /** ComfyUI 变体专用:工作流模板 key(workflows/<key>.json) */
  workflow?: string;
  /**
   * 变体级轮询总超时(毫秒),覆盖视频轮询默认预算(2 小时)。
   *
   * 用途:慢速变体(高分辨率/高步数/长时长)单条任务的生成时间可能超过默认上限,
   * 超时会被判失败而远端仍在生成 → 结果无人收集、白耗 GPU。
   * 由厂商在各自 model.json 里声明,公共层只读取、不含任何厂商特判。
   */
  polling_timeout_ms?: number;
}

/** 速率限制配置（带默认值） */
export interface VariantRateLimits {
  rpm: number;
  concurrentLimit?: number;
  ipm?: number;
}

/**
 * 厂商账户余额查询配置（配置驱动，禁止在业务代码中硬编码厂商接口）
 * 配置在各 provider 的 model.json 顶层 balance 字段
 */
export interface ProviderBalanceConfig {
  url: string;
  method?: string; // 默认 GET
  currency?: string; // 静态币种/单位（如 CNY、积分），响应中有币种字段时优先用 extract.currency
  extract: {
    // 响应 JSON 的 dot 路径，支持 [0] 数组下标（如 balance_infos[0].total_balance）
    available: string; // 可用余额/积分
    currency?: string; // 币种字段路径
    granted?: string; // 赠送余额
    toppedUp?: string; // 充值余额
    cash?: string; // 现金余额
    voucher?: string; // 代金券余额
  };
}

export interface ModelConfig {
  id: string;
  name: string;
  description: string;
  variants?: VariantConfig[];
  config?: {
    apiKeyEnv?: string;
  };
  balance?: ProviderBalanceConfig;
  apiDocUrl?: string;
}

@Injectable()
export class ModelConfigService {
  private modelsDir: string;
  /** 额外模型配置目录(env CREATOR_EXTRA_MODEL_CONFIG_DIRS 指定),每个目录直接含一个 model.json */
  private extraModelDirs: string[] = [];

  constructor() {
    this.modelsDir = path.resolve(__dirname);

    // 额外模型配置目录:逗号分隔的目录列表,每个目录直接包含一个 model.json(即一个 provider 配置)。
    // 供派生版/下游部署在不向本目录增删文件的前提下注入模型清单(单一配置源原则);
    // 路径相对 process.cwd() 解析,并自动回退 dist/ 前缀(生产构建后 src 不在工作目录)。
    // 未配置时行为与原先完全一致。
    const raw = process.env.CREATOR_EXTRA_MODEL_CONFIG_DIRS || '';
    for (const entry of raw.split(',')) {
      const dir = entry.trim();
      if (!dir) continue;
      const candidates = [
        path.resolve(process.cwd(), dir),
        path.resolve(process.cwd(), 'dist', dir),
      ];
      const hit = candidates.find((c) =>
        fs.existsSync(path.join(c, 'model.json')),
      );
      if (hit) {
        this.extraModelDirs.push(hit);
      } else {
        console.warn(
          `[ModelConfigService] CREATOR_EXTRA_MODEL_CONFIG_DIRS 目录无 model.json,已忽略: ${dir}`,
        );
      }
    }
  }

  getAllModelConfigs(): ModelConfig[] {
    const configs: ModelConfig[] = [];

    if (!fs.existsSync(this.modelsDir)) {
      return configs;
    }

    const modelDirs = fs
      .readdirSync(this.modelsDir, { withFileTypes: true })
      .filter((dirent) => dirent.isDirectory())
      .map((dirent) => dirent.name);

    for (const modelDir of modelDirs) {
      const configFile = path.join(this.modelsDir, modelDir, 'model.json');
      if (fs.existsSync(configFile)) {
        try {
          const configContent = fs.readFileSync(configFile, 'utf-8');
          const modelConfig: ModelConfig = JSON.parse(configContent);
          configs.push(modelConfig);
        } catch (error) {
          console.error(
            `[ModelConfigService] 读取模型配置 ${modelDir} 失败:`,
            error,
          );
        }
      }
    }

    // 额外配置目录(env 注入的 provider,优先级低于内置目录,同 id 时内置优先)
    for (const extraDir of this.extraModelDirs) {
      const configFile = path.join(extraDir, 'model.json');
      try {
        const configContent = fs.readFileSync(configFile, 'utf-8');
        const modelConfig: ModelConfig = JSON.parse(configContent);
        if (configs.some((c) => c.id === modelConfig.id)) continue;
        configs.push(modelConfig);
      } catch (error) {
        console.error(
          `[ModelConfigService] 读取额外模型配置 ${configFile} 失败:`,
          error,
        );
      }
    }

    return configs;
  }

  getEnabledModels() {
    const configs = this.getAllModelConfigs();
    const enabledModels: Array<{
      id: string;
      name: string;
      description: string;
      variants?: Array<{
        id: string;
        name: string;
        type: 'text' | 'image' | 'video' | 'music' | 'voice';
        baseUrl: string;
        description?: string;
        enabled: boolean;
      }>;
    }> = [];

    for (const config of configs) {
      const hasEnabledVariants = config.variants?.some((v) => v.enabled);
      if (hasEnabledVariants) {
        enabledModels.push({
          id: config.id,
          name: config.name,
          description: config.description,
          variants: config.variants,
        });
      }
    }

    return enabledModels;
  }

  getEnabledVariants() {
    const configs = this.getAllModelConfigs();
    const enabledVariants: Array<{
      id: string;
      name: string;
      type: 'text' | 'image' | 'video' | 'music' | 'voice';
      description: string;
      enabled: boolean;
      duration?: DurationConfig;
      supports?: Record<string, any>;
      creditPrice?: number;
      creditPrice1080p?: number;
      resolutionPrices?: Record<
        string,
        { price?: number; credit_price?: number }
      >;
      price?: number;
      priceType?: string;
      maxDuration?: number;
      supportsLyrics?: boolean;
      rpm?: number;
      concurrentLimit?: number;
      ipm?: number;
    }> = [];

    for (const config of configs) {
      if (config.variants) {
        for (const variant of config.variants) {
          if (variant.enabled) {
            enabledVariants.push({
              id: variant.id,
              name: variant.name,
              type: variant.type,
              description: variant.description || config.description || '',
              enabled: variant.enabled,
              duration: variant.duration,
              supports: variant.supports,
              creditPrice: variant.credit_price,
              creditPrice1080p: variant.credit_price_1080p,
              resolutionPrices: variant.resolution_prices,
              price: variant.price,
              priceType: variant.priceType,
              maxDuration: (variant as any).maxDuration,
              supportsLyrics: (variant as any).supportsLyrics,
              rpm: variant.rpm,
              concurrentLimit: variant.concurrent_limit,
              ipm: variant.ipm,
            });
          }
        }
      }
    }

    return enabledVariants;
  }

  getVariantBaseUrl(variantId: string): string | undefined {
    const configs = this.getAllModelConfigs();
    for (const config of configs) {
      const variant = config.variants?.find(
        (v) => v.id === variantId && v.enabled,
      );
      if (variant) {
        return variant.baseUrl;
      }
    }
    return undefined;
  }

  getVariantCreditPrice(variantId: string): number | undefined {
    const configs = this.getAllModelConfigs();
    for (const config of configs) {
      const variant = config.variants?.find(
        (v) => v.id === variantId && v.enabled,
      );
      if (variant) {
        return variant.credit_price || 0;
      }
    }
    return undefined;
  }

  /**
   * 获取指定变体在指定输出分辨率下的积分单价（积分/秒）
   * model.json 配置了 resolution_prices 且包含该分辨率时返回对应价，
   * 否则返回 undefined（调用方回退到 credit_price 默认价）
   */
  getVariantResolutionCreditPrice(
    variantId: string,
    resolution?: string,
  ): number | undefined {
    if (!resolution) return undefined;
    const configs = this.getAllModelConfigs();
    for (const config of configs) {
      const variant = config.variants?.find(
        (v) => v.id === variantId && v.enabled,
      );
      if (variant) {
        const entry = variant.resolution_prices?.[resolution];
        return entry?.credit_price ?? undefined;
      }
    }
    return undefined;
  }

  /**
   * 获取指定 variant 是否记录厂商实际消耗的 tokens
   * 从 model.json 的 record_tokens 字段读取，默认不记录
   */
  getVariantRecordTokens(variantId: string): boolean {
    const configs = this.getAllModelConfigs();
    for (const config of configs) {
      const variant = config.variants?.find((v) => v.id === variantId);
      if (variant) {
        return variant.record_tokens === true;
      }
    }
    return false;
  }

  getAllVariantsWithPrice(): Array<{
    variantId: string;
    provider: string;
    name: string;
    creditPrice: number;
    type: string;
  }> {
    const configs = this.getAllModelConfigs();
    const result: Array<{
      variantId: string;
      provider: string;
      name: string;
      creditPrice: number;
      type: string;
    }> = [];

    for (const config of configs) {
      if (config.variants) {
        for (const variant of config.variants) {
          if (variant.enabled) {
            result.push({
              variantId: variant.id,
              provider: config.id,
              name: variant.name,
              creditPrice: variant.credit_price || 0,
              type: variant.type,
            });
          }
        }
      }
    }

    return result;
  }

  findProviderByVariantId(variantId: string): string | undefined {
    const configs = this.getAllModelConfigs();
    for (const config of configs) {
      const variant = config.variants?.find(
        (v) => v.id === variantId && v.enabled,
      );
      if (variant) {
        return config.id;
      }
    }
    return undefined;
  }

  /**
   * 单变体的「正文」输出预算（token）：
   *   variant.maxOutputTokens（provider model.json 声明的输出上限）
   *   − 推理变体的 config.reasoningTokenBuffer（思考与正文共享输出额度的预留）
   *
   * 用途：前端片段生成按该预算决定每批节拍数（拍数 × 12k 必须落在正文预算内），
   * 避免「思考 + 正文」撞上模型输出上限被截断。配置驱动（通用能力位），
   * 未声明 maxOutputTokens 时返回 undefined，调用方回退默认批大小。
   */
  private computeOutputTokenBudget(
    config: ModelConfig,
    variant: VariantConfig,
  ): number | undefined {
    const maxOutputTokens = (variant as any).maxOutputTokens;
    if (
      typeof maxOutputTokens !== 'number' ||
      !Number.isFinite(maxOutputTokens) ||
      maxOutputTokens <= 0
    ) {
      return undefined;
    }
    const buffer =
      (variant as any).reasoning === true
        ? Number((config.config as any)?.reasoningTokenBuffer) || 0
        : 0;
    return Math.max(0, maxOutputTokens - buffer);
  }

  /** 获取单个模型变体的「正文」输出预算（未启用/未配置返回 undefined） */
  getVariantOutputTokenBudget(variantId: string): number | undefined {
    const configs = this.getAllModelConfigs();
    for (const config of configs) {
      const variant = config.variants?.find(
        (v) => v.id === variantId && v.enabled,
      );
      if (!variant) continue;
      return this.computeOutputTokenBudget(config, variant);
    }
    return undefined;
  }

  /**
   * 一次性构建「变体 ID → 正文输出预算」映射：
   * 模型列表接口一次扫描全部 model.json 再查表，避免每个变体都重复读盘。
   */
  getOutputTokenBudgetMap(): Map<string, number> {
    const map = new Map<string, number>();
    for (const config of this.getAllModelConfigs()) {
      for (const variant of config.variants || []) {
        if (!variant.enabled) continue;
        const budget = this.computeOutputTokenBudget(config, variant);
        if (budget !== undefined) map.set(variant.id, budget);
      }
    }
    return map;
  }

  /** 获取变体原始配置对象(含 workflow/supports 等全部字段),未找到返回 undefined */
  findVariant(variantId: string): VariantConfig | undefined {
    const configs = this.getAllModelConfigs();
    for (const config of configs) {
      const variant = config.variants?.find(
        (v) => v.id === variantId && v.enabled,
      );
      if (variant) {
        return variant;
      }
    }
    return undefined;
  }

  /**
   * 解析有效的模型变体 ID：requested 为已启用变体时原样返回（精确匹配，不做字符串前缀推断）；
   * 否则回退 fallback（由调用方提供，如类型默认模型），仍无法解析时返回原值（由路由层报错）。
   * 替代业务代码中散落的 modelMap 硬编码映射（模型映射关系的单一配置源入口）。
   */
  resolveVariantId(
    requested: string | undefined,
    fallback?: string,
  ): string {
    const id = (requested || '').trim();
    if (id && this.findProviderByVariantId(id)) return id;
    return (fallback || '').trim() || id;
  }

  /** 获取模型变体的 supports 配置（能力标记） */
  getVariantSupports(variantId: string): Record<string, any> | undefined {
    const configs = this.getAllModelConfigs();
    for (const config of configs) {
      const variant = config.variants?.find(
        (v) => v.id === variantId && v.enabled,
      );
      if (variant) {
        return variant.supports;
      }
    }
    return undefined;
  }

  /**
   * 判断模型变体是否支持深度思考（推理模型）。
   * 单一配置源：各 provider model.json 变体的 reasoning: true 字段，
   * 禁止在业务代码用模型名 includes() 推断。
   */
  isReasoningVariant(variantId: string): boolean {
    const configs = this.getAllModelConfigs();
    for (const config of configs) {
      const variant = config.variants?.find(
        (v) => v.id === variantId && v.enabled,
      );
      if (variant) {
        return (variant as any).reasoning === true;
      }
    }
    return false;
  }

  /**
   * 获取模型变体所属供应商的参考图提示词风格。
   * 多参考图生成时提示词如何引用各张图（如「图1」「图2」序号式，或自然语言式），
   * 属于供应商级规范，配置在各 model.json 顶层 referenceNoteStyle 字段
   * （variant 级同名字段可覆盖）。未配置默认 natural（自然语言描述，任何模型可读）。
   */
  getVariantReferenceNoteStyle(variantId: string): 'indexed' | 'natural' {
    const configs = this.getAllModelConfigs();
    for (const config of configs) {
      const variant = config.variants?.find(
        (v) => v.id === variantId && v.enabled,
      );
      if (variant) {
        const v = (variant as any).referenceNoteStyle;
        if (v === 'indexed' || v === 'natural') return v;
        const p = (config as any).referenceNoteStyle;
        if (p === 'indexed' || p === 'natural') return p;
        return 'natural';
      }
    }
    return 'natural';
  }

  getProviderConfig(providerId: string): ModelConfig | undefined {
    const configs = this.getAllModelConfigs();
    return configs.find((c) => c.id === providerId);
  }

  getVariantApiDocUrl(variantId: string): string | undefined {
    const configs = this.getAllModelConfigs();
    for (const config of configs) {
      const variant = config.variants?.find((v) => v.id === variantId);
      if (variant?.apiDocUrl) {
        return variant.apiDocUrl;
      }
    }
    return undefined;
  }

  /**
   * 获取指定 variant 的速率限制配置
   * 返回值中的字段都有合理默认值，调用方无需处理 undefined
   */
  getVariantRateLimits(variantId: string): VariantRateLimits {
    const defaults: VariantRateLimits = { rpm: 100 };
    const configs = this.getAllModelConfigs();
    for (const config of configs) {
      const variant = config.variants?.find(
        (v) => v.id === variantId && v.enabled,
      );
      if (variant) {
        return {
          rpm: variant.rpm ?? defaults.rpm,
          concurrentLimit: variant.concurrent_limit,
          ipm: variant.ipm,
        };
      }
    }
    return defaults;
  }
}
