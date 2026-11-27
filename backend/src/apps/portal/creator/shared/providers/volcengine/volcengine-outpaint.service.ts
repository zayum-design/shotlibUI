import { Injectable } from '@nestjs/common';
import * as fs from 'fs/promises';
import * as path from 'path';
import { Signer } from '@volcengine/openapi';
import { sanitizeErrorMessage } from '@core/common/utils/sanitize-error.util';
import { safeFetch } from '@core/common/utils/safe-fetch.util';
import { getMemberEnvValue } from '@/shared/member-env/member-env.context';

interface OutpaintResult {
  imageUrl: string;
  success: boolean;
  error?: string;
}

@Injectable()
export class VolcEngineOutpaintService {
  private readonly region = 'cn-north-1';
  private readonly service = 'cv';
  private readonly host = 'visual.volcengineapi.com';
  private readonly baseUrl = 'https://visual.volcengineapi.com';
  private readonly version = '2022-08-31';
  private readonly outputDir = path.join(
    process.cwd(),
    'workspace',
    'outpaint',
  );

  /**
   * 火山 AK/SK(SaaS 模式感知,getter 每次现取):
   * 有会员上下文时用该会员自备的 AK/SK(严格自备),无上下文回退 process.env。
   * 服务是单例,禁止构造函数缓存(并发请求会串凭据)。
   */
  private get ak(): string {
    return getMemberEnvValue('VOLCENGINE_AK').trim();
  }

  private get sk(): string {
    return getMemberEnvValue('VOLCENGINE_SK').trim();
  }

  constructor() {
    this.ensureOutputDir();
  }

  private async ensureOutputDir(): Promise<void> {
    try {
      await fs.access(this.outputDir);
    } catch {
      await fs.mkdir(this.outputDir, { recursive: true });
    }
  }

  isEnabled(): boolean {
    return !!this.ak && !!this.sk;
  }

  async outpaint(
    referenceImageUrl: string,
    customPrompt?: string,
    baseUrl?: string,
  ): Promise<OutpaintResult> {
    if (!this.isEnabled()) {
      return {
        success: false,
        imageUrl: '',
        error:
          '火山引擎智能扩图服务未启用（请配置 VOLCENGINE_AK 和 VOLCENGINE_SK）',
      };
    }

    try {
      console.log(
        `[VolcEngineOutpaintService] 开始智能扩图，参考图: ${referenceImageUrl}`,
      );

      const imageBase64 = await this.downloadImageAsBase64(referenceImageUrl);
      if (!imageBase64) {
        return { success: false, imageUrl: '', error: '下载参考图片失败' };
      }

      const taskId = await this.submitTask(imageBase64, customPrompt);
      if (!taskId) {
        return { success: false, imageUrl: '', error: '提交扩图任务失败' };
      }

      console.log(
        `[VolcEngineOutpaintService] 任务提交成功，taskId: ${taskId}`,
      );

      const resultBase64 = await this.pollTaskResult(taskId);
      if (!resultBase64) {
        return {
          success: false,
          imageUrl: '',
          error: '扩图任务执行失败或超时',
        };
      }

      const imageUrl = await this.saveResultImage(resultBase64, baseUrl);
      console.log(
        `[VolcEngineOutpaintService] 扩图完成，结果保存至: ${imageUrl}`,
      );

      return { success: true, imageUrl };
    } catch (error: any) {
      console.error(
        '[VolcEngineOutpaintService] 智能扩图失败:',
        sanitizeErrorMessage(error?.message || '未知错误'),
      );
      return {
        success: false,
        imageUrl: '',
        error: sanitizeErrorMessage(error?.message || '智能扩图失败'),
      };
    }
  }

  private async downloadImageAsBase64(
    imageUrl: string,
  ): Promise<string | null> {
    try {
      // SSRF 防护（安全修复）：参考图 URL 可被客户端指定，必须校验目标非内网且禁止重定向
      const response = await safeFetch(
        imageUrl,
        {
          headers: {
            'User-Agent':
              'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
          },
        },
        { timeoutMs: 30_000, maxSizeBytes: 50 * 1024 * 1024 },
      );

      if (!response.ok) {
        console.warn(
          `[VolcEngineOutpaintService] 下载图片失败: ${imageUrl}, 状态: ${response.status}`,
        );
        return null;
      }

      const arrayBuffer = await response.arrayBuffer();
      const buffer = Buffer.from(arrayBuffer);
      return buffer.toString('base64');
    } catch (error) {
      console.error(
        `[VolcEngineOutpaintService] 下载图片失败: ${imageUrl}`,
        error,
      );
      return null;
    }
  }

  private async submitTask(
    imageBase64: string,
    customPrompt?: string,
  ): Promise<string | null> {
    const body = JSON.stringify({
      req_key: 'i2i_outpainting',
      binary_data_base64: [imageBase64],
      ...(customPrompt ? { custom_prompt: customPrompt } : {}),
    });

    const url = `${this.baseUrl}/?Action=CVSync2AsyncSubmitTask&Version=${this.version}`;
    const headers = this.signRequest('POST', 'CVSync2AsyncSubmitTask', body);

    const response = await fetch(url, {
      method: 'POST',
      headers,
      body,
    });

    const result = await response.json();
    console.log(
      `[VolcEngineOutpaintService] 提交任务响应:`,
      JSON.stringify(result, null, 2),
    );

    if (result.code !== 10000 && result.code !== undefined) {
      console.error(
        `[VolcEngineOutpaintService] 提交任务失败: ${sanitizeErrorMessage(result.message || JSON.stringify(result))}`,
      );
      return null;
    }

    return result.data?.task_id || result.task_id || null;
  }

  private async pollTaskResult(
    taskId: string,
    maxAttempts = 30,
    intervalMs = 2000,
  ): Promise<string | null> {
    const body = JSON.stringify({
      req_key: 'i2i_outpainting',
      task_id: taskId,
    });

    const url = `${this.baseUrl}/?Action=CVSync2AsyncGetResult&Version=${this.version}`;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      console.log(
        `[VolcEngineOutpaintService] 轮询任务状态: ${taskId}, 第 ${attempt}/${maxAttempts} 次`,
      );

      await new Promise((resolve) => setTimeout(resolve, intervalMs));

      const headers = this.signRequest('POST', 'CVSync2AsyncGetResult', body);
      const response = await fetch(url, {
        method: 'POST',
        headers,
        body,
      });

      const result = await response.json();
      console.log(
        `[VolcEngineOutpaintService] 查询结果响应:`,
        JSON.stringify(result, null, 2),
      );

      if (result.code !== 10000 && result.code !== undefined) {
        console.error(
          `[VolcEngineOutpaintService] 查询任务失败: ${sanitizeErrorMessage(result.message || JSON.stringify(result))}`,
        );
        continue;
      }

      const status = result.data?.status;
      if (status === 'done') {
        const binaryData = result.data?.binary_data_base64;
        if (
          Array.isArray(binaryData) &&
          binaryData.length > 0 &&
          binaryData[0]
        ) {
          return binaryData[0];
        }
        const imageUrl =
          result.data?.image_urls?.[0] || result.data?.result_url;
        if (imageUrl) {
          const downloaded = await this.downloadImageAsBase64(imageUrl);
          return downloaded;
        }
        return null;
      }

      if (status === 'failed' || status === 'error') {
        console.error(
          `[VolcEngineOutpaintService] 任务执行失败: ${sanitizeErrorMessage(result.data?.message || JSON.stringify(result))}`,
        );
        return null;
      }
    }

    console.error(`[VolcEngineOutpaintService] 轮询超时，taskId: ${taskId}`);
    return null;
  }

  private async saveResultImage(
    base64Data: string,
    baseUrl?: string,
  ): Promise<string> {
    await this.ensureOutputDir();
    const fileName = `outpaint_${Date.now()}_${Math.random().toString(36).substring(2, 10)}.png`;
    const filePath = path.join(this.outputDir, fileName);
    const buffer = Buffer.from(base64Data, 'base64');
    await fs.writeFile(filePath, buffer);

    if (baseUrl) {
      return `${baseUrl}/api/workspace/outpaint/${fileName}`;
    }
    return `/api/workspace/outpaint/${fileName}`;
  }

  private signRequest(
    method: string,
    action: string,
    body: string,
  ): Record<string, string> {
    const request = {
      region: this.region,
      method,
      pathname: '/',
      headers: {
        host: this.host,
        'content-type': 'application/json',
      },
      body,
      params: {
        Action: action,
        Version: this.version,
      },
    };

    const signer = new Signer(request, this.service);
    signer.addAuthorization({ accessKeyId: this.ak, secretKey: this.sk });

    return request.headers;
  }
}
