import {
  Injectable,
  NestInterceptor,
  ExecutionContext,
  CallHandler,
  Logger,
} from '@nestjs/common';
import { Observable } from 'rxjs';
import { tap } from 'rxjs/operators';
import { Request, Response } from 'express';
import * as fs from 'fs';
import * as path from 'path';
import { v4 as uuidv4 } from 'uuid';
import { writeToLogFile } from '@/shared/core/utils/log-writer.util';

// 缓存已加载的系统提示词
const systemPromptCache: Map<string, string> = new Map();

interface RequestLogEntry {
  requestId: string;
  timestamp: string;
  type: 'request';
  method: string;
  url: string;
  ip: string;
  userAgent: string;
  headers: Record<string, string>;
  query: Record<string, any>;
  params: Record<string, any>;
  body: any;
  systemPrompt?: string;
}

interface ResponseLogEntry {
  requestId: string;
  timestamp: string;
  type: 'response';
  method: string;
  url: string;
  statusCode: number;
  responseTime: number;
  data: any;
  error?: string;
}

@Injectable()
export class LoggingInterceptor implements NestInterceptor {
  private readonly logger = new Logger('HTTP');
  private readonly requestLogger = new Logger('HTTP_REQUEST');
  private readonly responseLogger = new Logger('HTTP_RESPONSE');

  // 大模型相关端点路径
  private readonly llmEndpoints = [
    // 剧本处理
    '/api/script/generate',
    '/api/script/parse',
    '/api/script/expand',
    // 片段处理
    '/api/episode/generate',
    '/api/episode/',
    // 角色处理
    '/api/character/',
    // 文本处理
    '/api/creator/text-processing/',
    // 图片处理
    '/api/creator/image-processing/',
    // 视频处理
    '/api/creator/video-processing/',
    // 音乐处理
    '/api/music/',
    // 模型相关
    '/api/creator/models',
  ];

  intercept(context: ExecutionContext, next: CallHandler): Observable<any> {
    const ctx = context.switchToHttp();
    const request = ctx.getRequest<Request>();
    const response = ctx.getResponse<Response>();

    const { method, originalUrl, ip, body, headers, query, params } = request;
    const userAgent = request.get('user-agent') || '';
    const startTime = Date.now();

    // 生成唯一请求ID
    const requestId = uuidv4();

    // 将 requestId 添加到响应头，方便追踪
    response.setHeader('X-Request-ID', requestId);

    // 判断是否是大模型请求
    const isLLMRequest = this.isLLMRequest(originalUrl);

    // 清理并准备请求体
    let sanitizedBody = this.sanitizeBody(body);
    // 会员个人配置路径(2026-11-26):请求/响应里的 values 全掩码——
    // 本拦截器会把完整 body/data 写进 api 日志文件,密钥绝不能明文落盘
    if (this.isMemberEnvSettingsPath(originalUrl)) {
      sanitizedBody = this.maskMemberEnvValues(sanitizedBody);
    }

    // 记录请求日志（立即记录）
    const requestLog: RequestLogEntry = {
      requestId,
      timestamp: new Date().toISOString(),
      type: 'request',
      method,
      url: originalUrl,
      ip: ip || 'unknown',
      userAgent,
      headers: this.sanitizeHeaders(headers),
      query: query || {},
      params: params || {},
      body: sanitizedBody,
    };

    // 如果是 LLM 请求，加载系统提示词
    if (isLLMRequest) {
      const systemPrompt = this.loadSystemPrompt(body);
      if (systemPrompt) {
        requestLog.systemPrompt = systemPrompt;
      }
    }

    // 立即记录请求日志
    this.logRequest(requestLog, isLLMRequest);

    // 控制台输出简要信息
    this.logger.log(`[${requestId}] ${method} ${originalUrl} - IP: ${ip}`);

    return next.handle().pipe(
      tap({
        next: (data) => {
          const responseTime = Date.now() - startTime;
          const statusCode = response.statusCode;

          // 敏感路径的响应掩码(凭据不落日志文件):
          // 会员个人配置的 values(密钥) / 认证接口的 token 与 secret(登录凭据、agent 授权私钥)
          const safeData = this.maskSensitiveResponse(data, originalUrl);

          // 记录响应日志
          const responseLog: ResponseLogEntry = {
            requestId,
            timestamp: new Date().toISOString(),
            type: 'response',
            method,
            url: originalUrl,
            statusCode,
            responseTime,
            data: safeData,
          };

          // 记录响应
          this.logResponse(responseLog, isLLMRequest);

          // 控制台输出
          this.logger.log(
            `[${requestId}] ${method} ${originalUrl} - Status: ${statusCode} - Time: ${responseTime}ms`,
          );
        },
        error: (error: any) => {
          const responseTime = Date.now() - startTime;
          const statusCode = error.status || 500;

          const errorMessage =
            error instanceof Error ? error.message : String(error);
          const errorStack = error instanceof Error ? error.stack : undefined;

          // 记录错误响应日志
          const responseLog: ResponseLogEntry = {
            requestId,
            timestamp: new Date().toISOString(),
            type: 'response',
            method,
            url: originalUrl,
            statusCode,
            responseTime,
            data: { error: errorMessage },
            error: errorStack,
          };

          this.logResponse(responseLog, isLLMRequest);

          // 控制台输出
          this.logger.error(
            `[${requestId}] ${method} ${originalUrl} - Status: ${statusCode} - Time: ${responseTime}ms - Error: ${errorMessage}`,
          );
        },
      }),
    );
  }

  /**
   * 判断是否是大模型请求
   */
  private isLLMRequest(url: string): boolean {
    return this.llmEndpoints.some((endpoint) => url.includes(endpoint));
  }

  /** 是否为会员个人配置接口(该路径的 values 含密钥,请求/响应日志都要掩码) */
  private isMemberEnvSettingsPath(url: string): boolean {
    return url.includes('/api/creator/member-env/');
  }

  /**
   * 响应落日志前的敏感信息掩码(按路径分派)
   * - 会员个人配置:values 全掩码
   * - 认证接口(/api/auth/):token / secret 全掩码
   *   (登录响应里的会员票据、agent 链接授权的私钥与领取到的票据,都是可直接使用的凭据)
   */
  private maskSensitiveResponse(data: any, url: string): any {
    if (this.isMemberEnvSettingsPath(url)) {
      return this.maskMemberEnvValues(data);
    }
    if (url.includes('/api/auth/')) {
      return this.maskAuthCredentials(data);
    }
    return data;
  }

  /**
   * 把认证接口响应里的 token / secret 掩码(保留键名,值统一 ***)。
   * 响应形态是 handler 的原始返回值 { success, data: { token?, secret?, ... } };
   * 不改原对象(它还要被 ResponseInterceptor 包装后发给调用方)。
   */
  private maskAuthCredentials(data: any): any {
    if (!data || typeof data !== 'object' || Array.isArray(data)) return data;
    const inner = data.data;
    if (!inner || typeof inner !== 'object' || Array.isArray(inner)) return data;
    if (inner.token === undefined && inner.secret === undefined) return data;
    const masked: Record<string, any> = { ...inner };
    for (const key of ['token', 'secret']) {
      if (masked[key] !== undefined) masked[key] = '***';
    }
    return { ...data, data: masked };
  }

  /**
   * 递归把对象中名为 values 的对象字段整体掩码(保留键名,值统一 ***):
   * 覆盖 PUT 请求体 { values } 与 GET/PUT 响应 { data: { values } } 两种形态
   */
  private maskMemberEnvValues(obj: any): any {
    if (!obj || typeof obj !== 'object') return obj;
    if (Array.isArray(obj)) return obj.map((o) => this.maskMemberEnvValues(o));
    const clone: Record<string, any> = { ...obj };
    if (
      clone.values &&
      typeof clone.values === 'object' &&
      !Array.isArray(clone.values)
    ) {
      clone.values = Object.fromEntries(
        Object.keys(clone.values).map((k) => [k, '***']),
      );
    }
    return clone;
  }

  /**
   * stdout 单条日志的最大字符数(约 4KB)。
   * 背景:export-zip / sync 等端点的请求体携带全量 workflowData(数 MB),
   * 全量 stringify 打进 stdout 会把 nohup 单文件日志(.build/backend.log)
   * 撑到数百 MB。stdout 只保留摘要;完整 body 仍写入按分钟分片的 api 日志文件
   * (writeToLogFile,排障事实源)。
   */
  private readonly MAX_CONSOLE_LOG_CHARS = 4000;

  /**
   * 生成 stdout 版日志:超限时截断大字段(body/data/systemPrompt),保留定位信息与内容预览
   */
  private stringifyForConsole(entry: RequestLogEntry | ResponseLogEntry): string {
    // 第一次用无缩进快速测长(带缩进序列化更慢且更占内存,大 body 时差距明显)
    const rawLength = JSON.stringify(entry).length;
    if (rawLength <= this.MAX_CONSOLE_LOG_CHARS) {
      return JSON.stringify(entry, null, 2);
    }
    const truncated: Record<string, any> = { ...entry };
    const preview = (value: any): any => {
      const s = JSON.stringify(value);
      return `[截断:全量 ${s.length} 字符] ${s.substring(0, 200)}...`;
    };
    if ('body' in truncated && truncated.body !== undefined) {
      truncated.body = preview(truncated.body);
    }
    if ('data' in truncated && truncated.data !== undefined) {
      truncated.data = preview(truncated.data);
    }
    if ('error' in truncated && typeof truncated.error === 'string') {
      truncated.error = preview(truncated.error);
    }
    // LLM 请求的 systemPrompt 是全量提示词(可达数万字符),同样截断
    if (
      'systemPrompt' in truncated &&
      typeof truncated.systemPrompt === 'string' &&
      truncated.systemPrompt.length > 200
    ) {
      truncated.systemPrompt = preview(truncated.systemPrompt);
    }
    let text = JSON.stringify(truncated, null, 2);
    // 极端情况(单字段 preview 后仍超限,如 headers 异常大)兜底硬截断
    if (text.length > this.MAX_CONSOLE_LOG_CHARS) {
      text = text.substring(0, this.MAX_CONSOLE_LOG_CHARS) + '...[硬截断]';
    }
    return text;
  }

  /**
   * 记录请求日志
   */
  private logRequest(logEntry: RequestLogEntry, isLLMRequest: boolean): void {
    // 控制台输出(stdout 版:大 body 截断,全量在 api 分片日志文件)
    this.requestLogger.debug(
      `[${logEntry.requestId}] Request: ${this.stringifyForConsole(logEntry)}`,
    );

    // 所有请求都写入日志文件（不只是 LLM 请求）
    this.writeToLogFile(logEntry);

    if (isLLMRequest) {
      this.logger.log(`[Logging] LLM 请求已记录: ${logEntry.url}`);
    }
  }

  /**
   * 记录响应日志
   */
  private logResponse(logEntry: ResponseLogEntry, isLLMRequest: boolean): void {
    // 控制台输出(stdout 版:大 data 截断,全量在 api 分片日志文件)
    this.responseLogger.debug(
      `[${logEntry.requestId}] Response: ${this.stringifyForConsole(logEntry)}`,
    );

    // 所有响应都写入日志文件（不只是 LLM 请求）
    this.writeToLogFile(logEntry);

    if (isLLMRequest) {
      this.logger.log(
        `[Logging] LLM 响应已记录: ${logEntry.url} - ${logEntry.statusCode}`,
      );
    }
  }

  /**
   * 写入日志到文件（按日期分文件）
   */
  private writeToLogFile(logEntry: RequestLogEntry | ResponseLogEntry): void {
    writeToLogFile(logEntry);
  }

  /**
   * 加载系统提示词
   * 支持从 promptType 或直接从 body.systemPrompt 获取
   */
  private loadSystemPrompt(body: any): string | null {
    // 1. 如果 body 中有直接的 systemPrompt，直接返回
    if (body?.systemPrompt && typeof body.systemPrompt === 'string') {
      return body.systemPrompt;
    }

    // 2. 如果有 promptType，尝试从文件加载
    const promptType = body?.promptType;
    if (promptType && typeof promptType === 'string') {
      // 检查缓存
      if (systemPromptCache.has(promptType)) {
        return systemPromptCache.get(promptType)!;
      }

      // 构建文件路径
      const parts = promptType.split('/');
      const promptName = parts.pop(); // 获取最后一部分作为文件名
      const subPath = parts.join('/'); // 剩余部分作为子路径

      const possiblePaths = [
        path.join(
          process.cwd(),
          'src',
          'assets',
          'prompts',
          subPath,
          `${promptName}.md`,
        ),
        path.join(
          process.cwd(),
          'dist',
          'assets',
          'prompts',
          subPath,
          `${promptName}.md`,
        ),
        path.join(
          process.cwd(),
          'assets',
          'prompts',
          subPath,
          `${promptName}.md`,
        ),
      ];

      for (const filePath of possiblePaths) {
        if (fs.existsSync(filePath)) {
          try {
            const content = fs.readFileSync(filePath, 'utf-8');
            // 缓存内容
            systemPromptCache.set(promptType, content);
            return content;
          } catch (error) {
            this.logger.warn(`读取系统提示词文件失败: ${filePath}`);
          }
        }
      }
    }

    return null;
  }

  /**
   * 敏感值部分隐藏：前4位 + **** + 后4位
   */
  private maskSensitiveValue(value: string): string {
    if (!value || value.length <= 8) return '****';
    return value.substring(0, 4) + '****' + value.substring(value.length - 4);
  }

  /**
   * 清理请求头，敏感信息部分隐藏
   */
  private sanitizeHeaders(headers: any): Record<string, string> {
    const sanitized: Record<string, string> = {};
    const sensitiveHeaders = [
      'authorization',
      'cookie',
      'x-api-key',
      'api-key',
    ];

    for (const [key, value] of Object.entries(headers)) {
      const lowerKey = key.toLowerCase();
      if (sensitiveHeaders.some((sh) => lowerKey.includes(sh))) {
        const strValue =
          typeof value === 'string' ? value : JSON.stringify(value);
        sanitized[key] = this.maskSensitiveValue(strValue);
      } else if (typeof value === 'string') {
        sanitized[key] = value;
      } else {
        sanitized[key] = JSON.stringify(value);
      }
    }

    return sanitized;
  }

  /**
   * 清理请求体，移除敏感信息
   */
  private sanitizeBody(body: any): any {
    if (!body || typeof body !== 'object') {
      return body;
    }

    const sanitized = { ...body };
    const sensitiveFields = [
      'password',
      'token',
      'secret',
      'apikey',
      'api_key',
      'access_token',
      'refresh_token',
    ];

    for (const field of sensitiveFields) {
      if (sanitized[field] !== undefined) {
        sanitized[field] = '[REDACTED]';
      }
    }

    return sanitized;
  }

  /**
   * 摘要响应数据，避免日志过大（用于非 LLM 请求）
   */
  private summarizeResponse(data: any): any {
    if (!data || typeof data !== 'object') {
      return data;
    }

    // 如果是API响应格式（有success/data/message）
    if ('success' in data && 'data' in data) {
      return {
        success: data.success,
        message: data.message || '',
        data:
          typeof data.data === 'object'
            ? this.limitObjectDepth(data.data, 2)
            : data.data,
      };
    }

    // 特殊处理：如果数据包含text字段且text字段是字符串，尝试解析其中的JSON
    if ('text' in data && typeof data.text === 'string') {
      const text = data.text;

      // 尝试解析text中的JSON内容
      try {
        // 检查是否包含JSON代码块标记
        const jsonMatch = text.match(/```json\s*([\s\S]*?)\s*```/);
        if (jsonMatch) {
          const jsonStr = jsonMatch[1];
          const parsed = JSON.parse(jsonStr);

          // 创建摘要信息
          return {
            ...data,
            text: {
              originalLength: text.length,
              parsedSummary: this.createJsonSummary(parsed),
              preview:
                text.substring(0, 100) + (text.length > 100 ? '...' : ''),
            },
          };
        }

        // 如果没有代码块标记，尝试直接解析
        const parsed = JSON.parse(text);
        return {
          ...data,
          text: {
            originalLength: text.length,
            parsedSummary: this.createJsonSummary(parsed),
            preview: text.substring(0, 100) + (text.length > 100 ? '...' : ''),
          },
        };
      } catch (error) {
        // 解析失败，返回原始数据的简化版本
        return {
          ...data,
          text: {
            originalLength: text.length,
            preview: text.substring(0, 150) + (text.length > 150 ? '...' : ''),
            parseError: '无法解析JSON',
          },
        };
      }
    }

    // 对于大型对象，只保留类型信息
    if (Array.isArray(data)) {
      return `[Array of ${data.length} items]`;
    }

    if (Buffer.isBuffer(data)) {
      return '[Buffer]';
    }

    // 对于普通对象，限制深度
    return this.limitObjectDepth(data, 2);
  }

  /**
   * 创建JSON数据的摘要
   */
  private createJsonSummary(data: any): any {
    if (!data || typeof data !== 'object') {
      return data;
    }

    if (Array.isArray(data)) {
      if (data.length === 0) return '[空数组]';

      // 如果是shots数组，提取关键信息
      if (data.length > 0 && data[0].id && data[0].id.startsWith('shot_')) {
        return {
          type: 'shots',
          count: data.length,
          shots: data.map((shot: any) => ({
            id: shot.id,
            duration: shot.duration,
            shotType: shot.shotType,
            cameraAngle: shot.cameraAngle,
            lighting: shot.lighting,
            mood: shot.mood,
            promptPreview: shot.prompt
              ? shot.prompt.substring(0, 50) +
                (shot.prompt.length > 50 ? '...' : '')
              : undefined,
          })),
        };
      }

      return `[数组，${data.length}个元素]`;
    }

    // 对于对象，提取关键字段
    const summary: any = {};
    const keys = Object.keys(data);

    for (const key of keys.slice(0, 5)) {
      // 只取前5个字段
      const value = data[key];
      if (value === null || value === undefined) {
        summary[key] = value;
      } else if (typeof value === 'string') {
        summary[key] =
          value.length > 50 ? value.substring(0, 50) + '...' : value;
      } else if (typeof value === 'number' || typeof value === 'boolean') {
        summary[key] = value;
      } else if (Array.isArray(value)) {
        summary[key] = `[数组，${value.length}个元素]`;
      } else if (typeof value === 'object') {
        summary[key] = '{...}';
      }
    }

    if (keys.length > 5) {
      summary._more = `+${keys.length - 5}个字段`;
    }

    return summary;
  }

  /**
   * 限制对象深度（用于普通请求的摘要）
   */
  private limitObjectDepth(obj: any, depth: number): any {
    // 如果深度为0或obj不是对象，返回简化表示
    if (depth <= 0) {
      if (obj === null || obj === undefined) return obj;
      if (typeof obj !== 'object') return obj; // 基本类型直接返回
      if (Array.isArray(obj)) return `[Array(${obj.length})]`;
      if (Buffer.isBuffer(obj)) return '[Buffer]';
      if (obj instanceof Date) return obj.toISOString();
      // 对于普通对象，返回简化的JSON表示
      try {
        const keys = Object.keys(obj);
        return `{${keys.slice(0, 3).join(', ')}${keys.length > 3 ? `,... +${keys.length - 3} more` : ''}}`;
      } catch {
        return '{...}';
      }
    }

    // 如果obj不是对象或是null/undefined，直接返回
    if (!obj || typeof obj !== 'object') {
      return obj;
    }

    if (Array.isArray(obj)) {
      return obj.map((item) => this.limitObjectDepth(item, depth - 1));
    }

    const limited: any = {};
    for (const key in obj) {
      if (Object.prototype.hasOwnProperty.call(obj, key)) {
        limited[key] = this.limitObjectDepth(obj[key], depth - 1);
      }
    }
    return limited;
  }
}
