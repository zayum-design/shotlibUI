import { BaseErrorParser } from '@/shared/ai/domain/errors/base-error-parser';
import { ParsedModelError } from '@/shared/ai/domain/errors/model-error-parser.interface';

/**
 * H3C 本地推理厂商错误解析器
 *
 * h3.c 是本地命令行二进制（非 HTTP 服务），错误来源只有子进程退出码 + stderr 文本，
 * 不涉及 HTTP 状态码 / 业务响应 JSON，故 parseBusinessError 恒返回 null；
 * 具体失败信息由 adapter 在 query 阶段从子进程 stderr 提取后直接抛 ModelException。
 */
export class H3CErrorParser extends BaseErrorParser {
  protected readonly providerName = 'H3C 本地';

  parseBusinessError(_rawData: any): ParsedModelError | null {
    return null;
  }
}
