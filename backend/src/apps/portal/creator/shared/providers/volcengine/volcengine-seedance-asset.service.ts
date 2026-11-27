import { Injectable, Logger } from '@nestjs/common';
import { Signer } from '@volcengine/openapi';
import { sanitizeErrorMessage } from '@core/common/utils/sanitize-error.util';
import { getMemberEnvValue } from '@/shared/member-env/member-env.context';

interface VerifySessionResult {
  bytedToken: string;
  h5Url: string;
}

interface VerifyResultResult {
  groupId: string;
}

interface CreateAssetResult {
  assetId: string;
}

interface CreateAssetGroupResult {
  groupId: string;
}

interface GetAssetResult {
  assetId: string;
  groupId: string;
  status: string; // Active | Processing | Failed
  url?: string;
  assetType?: string;
}

interface ListAssetsResult {
  assets: Array<{
    id: string;
    groupId: string;
    status: string;
    url?: string;
    assetType?: string;
  }>;
}

@Injectable()
export class VolcengineSeedanceAssetService {
  private readonly logger = new Logger(VolcengineSeedanceAssetService.name);
  private readonly region = 'cn-north-1';
  private readonly service = 'ark';
  private readonly host = 'open.volcengineapi.com';
  private readonly baseUrl = 'https://open.volcengineapi.com';
  private readonly version = '2024-01-01';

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

  isEnabled(): boolean {
    return !!this.ak && !!this.sk;
  }

  // ==================== Seedance 资产 API ====================

  /**
   * Step 1: 创建真人验证会话
   * Action: CreateVisualValidateSession
   */
  async createVisualValidateSession(
    callbackUrl: string,
    projectName: string = 'default',
  ): Promise<VerifySessionResult> {
    const body = JSON.stringify({
      CallbackURL: callbackUrl,
      ProjectName: projectName,
    });
    const result = await this.callArkApi('CreateVisualValidateSession', body);
    return {
      bytedToken: result.BytedToken,
      h5Url: result.H5Link,
    };
  }

  /**
   * Step 2: 获取验证结果（获取 GroupId）
   * Action: GetVisualValidateResult
   */
  async getVisualValidateResult(
    bytedToken: string,
    projectName: string = 'default',
  ): Promise<VerifyResultResult> {
    const body = JSON.stringify({
      BytedToken: bytedToken,
      ProjectName: projectName,
    });
    const result = await this.callArkApi('GetVisualValidateResult', body);
    return {
      groupId: result.GroupId,
    };
  }

  /**
   * Step 3: 创建资产（上传图片到资产组）
   * Action: CreateAsset
   */
  async createAsset(
    groupId: string,
    imageUrl: string,
    assetType: string = 'Image',
    projectName: string = 'default',
  ): Promise<CreateAssetResult> {
    const body = JSON.stringify({
      GroupId: groupId,
      URL: imageUrl,
      AssetType: assetType,
      ProjectName: projectName,
    });
    const result = await this.callArkApi('CreateAsset', body);
    return {
      assetId: result.Id,
    };
  }

  /**
   * 创建虚拟人像素材组（用于 AIGC 虚拟人像）
   * Action: CreateAssetGroup
   */
  async createAssetGroup(
    name: string,
    description: string = '',
    projectName: string = 'default',
  ): Promise<CreateAssetGroupResult> {
    const body = JSON.stringify({
      Name: name,
      Description: description,
      GroupType: 'AIGC', // 虚拟人像素材
      ProjectName: projectName,
    });
    const result = await this.callArkApi('CreateAssetGroup', body);
    return {
      groupId: result.Id,
    };
  }

  /**
   * 列出素材组
   * Action: ListAssetGroups
   */
  async listAssetGroups(projectName: string = 'default'): Promise<{
    groups: Array<{ id: string; name: string; groupType: string }>;
  }> {
    const body = JSON.stringify({
      Filter: {
        GroupType: 'AIGC',
      },
      PageNumber: 1,
      PageSize: 50,
      ProjectName: projectName,
    });
    const result = await this.callArkApi('ListAssetGroups', body);
    const list = result?.Items || result?.Groups || [];
    return {
      groups: list.map((item: any) => ({
        id: item.Id,
        name: item.Name,
        groupType: item.GroupType,
      })),
    };
  }

  /**
   * Step 4: 查询资产状态
   * Action: GetAsset
   */
  async getAsset(
    assetId: string,
    projectName: string = 'default',
  ): Promise<GetAssetResult> {
    const body = JSON.stringify({
      Id: assetId,
      ProjectName: projectName,
    });
    const result = await this.callArkApi('GetAsset', body);
    return {
      assetId: result.Id,
      groupId: result.GroupId,
      status: result.Status,
      url: result.URL,
      assetType: result.AssetType,
    };
  }

  /**
   * Step 5: 列出资产组中的资产
   * Action: ListAssets
   */
  async listAssetsByGroup(
    groupId: string,
    projectName: string = 'default',
  ): Promise<ListAssetsResult> {
    const body = JSON.stringify({
      Filter: {
        GroupIds: [groupId],
      },
      PageNumber: 1,
      PageSize: 50,
      ProjectName: projectName,
    });
    const result = await this.callArkApi('ListAssets', body);
    const list = result?.Items || result?.Assets || [];
    return {
      assets: list.map((item: any) => ({
        id: item.Id,
        groupId: item.GroupId,
        status: item.Status,
        url: item.URL,
        assetType: item.AssetType,
      })),
    };
  }

  /**
   * 轮询资产直到状态变为 Active 或 Failed
   */
  async pollAssetUntilReady(
    assetId: string,
    maxAttempts: number = 30,
    intervalMs: number = 3000,
  ): Promise<{ status: string; assetId: string; url?: string }> {
    for (let i = 0; i < maxAttempts; i++) {
      await new Promise((resolve) => setTimeout(resolve, intervalMs));
      const asset = await this.getAsset(assetId);
      this.logger.log(
        `[poll] asset ${assetId} attempt ${i + 1}/${maxAttempts}: ${asset.status}`,
      );
      if (asset.status === 'Active') {
        return { status: 'Active', assetId: asset.assetId, url: asset.url };
      }
      if (asset.status === 'Failed') {
        return { status: 'Failed', assetId: asset.assetId };
      }
    }
    return { status: 'Timeout', assetId };
  }

  /**
   * 删除素材资产
   * Action: DeleteAsset
   */
  async deleteAsset(
    assetId: string,
    projectName: string = 'default',
  ): Promise<void> {
    const body = JSON.stringify({
      Id: assetId,
      ProjectName: projectName,
    });
    await this.callArkApi('DeleteAsset', body);
  }

  // ==================== 内部方法 ====================

  /** 调用 Ark API（AK/SK 签名） */
  private async callArkApi(action: string, body: string): Promise<any> {
    if (!this.isEnabled()) {
      throw new Error('火山引擎 AK/SK 未配置');
    }

    const url = `${this.baseUrl}/?Action=${action}&Version=${this.version}`;
    const headers = this.signRequest(action, body);

    this.logger.log(`[Seedance] ${action} 请求`);

    const response = await fetch(url, {
      method: 'POST',
      headers,
      body,
    });

    const text = await response.text();
    this.logger.log(
      `[Seedance] ${action} 响应: HTTP ${response.status} ${text.substring(0, 400)}`,
    );

    let result: any;
    try {
      result = JSON.parse(text);
    } catch {
      throw new Error(
        `${action} 响应解析失败: HTTP ${response.status} ${text.substring(0, 200)}`,
      );
    }

    // 检查火山引擎错误响应（Ark API 格式）
    if (result?.ResponseMetadata?.Error) {
      const err = result.ResponseMetadata.Error;
      const safeMessage = sanitizeErrorMessage(err.Message || '未知错误');
      throw new Error(`${action} 失败: [${err.Code}] ${safeMessage}`);
    }

    // Ark API 将业务数据包裹在 Result 字段中
    return result?.Result ?? result;
  }

  /** AK/SK 签名（复用 volcengine-outpaint.service.ts 相同模式） */
  private signRequest(action: string, body: string): Record<string, string> {
    const request = {
      region: this.region,
      method: 'POST',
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
