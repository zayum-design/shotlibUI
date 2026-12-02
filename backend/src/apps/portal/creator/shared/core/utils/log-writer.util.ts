import * as fs from 'fs';
import * as path from 'path';
import { maskSecretsDeep, maskSecretsInText } from './secret-mask.util';

/** 获取上海时区的格式化时间字符串 */
function getShanghaiTimeString(): string {
  return new Date()
    .toLocaleString('zh-CN', {
      timeZone: 'Asia/Shanghai',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    })
    .replace(/\//g, '-');
}

/**
 * 日志根目录:环境变量 LOG_DIR 可覆盖(绝对路径直接用,相对路径基于 cwd),默认 'logs'。
 * dev.sh 注入 logs/dev、build.sh 注入 logs/build——两个后端同机并行时日志目录隔离,
 * 排障不再混入另一环境的请求(2026-10-23 排障实锤:共用目录曾把 build 环境的
 * "喜剧风格"契约误判为 dev 项目状态)。不设置时与历史行为逐字节一致。
 */
function getLogRootDir(): string {
  const root = process.env.LOG_DIR || 'logs';
  return path.isAbsolute(root) ? root : path.join(process.cwd(), root);
}

/** 获取当前日志目录(按日期分) */
function getLogDir(baseDir: string): string {
  const now = new Date();
  const dateStr = now
    .toLocaleDateString('zh-CN', { timeZone: 'Asia/Shanghai' })
    .replace(/\//g, '-');
  const logDir = path.join(getLogRootDir(), baseDir, dateStr);
  if (!fs.existsSync(logDir)) {
    fs.mkdirSync(logDir, { recursive: true });
  }
  return logDir;
}

/** 获取当前「小时-分钟」文件名（按小时切分文件过大，细分到分钟） */
function getHourFilename(): string {
  const parts = new Date()
    .toLocaleTimeString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false })
    .split(':');
  return `${parts[0]}-${parts[1]}.log`;
}

/**
 * 写入通用日志到文件（非 LLM 日志，如 HTTP 请求、应用日志等）
 * 存储路径: logs/api/日期/小时.log
 */
export function writeToLogFile(logEntry: any): void {
  try {
    const logDir = getLogDir('api');
    const filePath = path.join(logDir, getHourFilename());

    const logLine =
      JSON.stringify(
        {
          ...logEntry,
          _logTime: getShanghaiTimeString(),
        },
        null,
        2,
      ) + '\n---\n';

    fs.appendFileSync(filePath, logLine, 'utf-8');
  } catch (error: any) {
    console.error(`[LogWriter] 写入日志文件失败: ${error.message}`);
  }
}

/**
 * 写入 LLM 大模型调用日志
 * 存储路径: logs/llm/日期/小时.log（文本格式，方便查看）
 * 同时写入 logs/api/日期/小时.log（JSON 格式，包含完整信息）
 */
export function writeLLMLog(
  provider: string,
  modelId: string,
  requestData: any,
  responseData: any,
  options?: {
    url?: string;
    method?: string;
    headers?: Record<string, string>;
    duration?: number;
  },
): void {
  try {
    const logDir = getLogDir('llm');
    const filePath = path.join(logDir, getHourFilename());

    // 凭据脱敏（2026-12-01）：托管 ComfyUI 把 api_key 放在基址查询串里，拼出来的每个请求地址
    // （options.url、request.baseUrl）都带着它——此前原样写进 llm 与 api 两个日志目录。
    // 只掩码「参数名=值」的值，提示词、剧本、响应的其它内容逐字不变（见 secret-mask.util.ts）。
    // 单次脱敏结果两处日志共用，不重复遍历。
    const safeLog = {
      url: maskSecretsInText(options?.url || ''),
      headers: maskSecretsDeep(options?.headers),
      request: maskSecretsDeep(requestData),
      response: maskSecretsDeep(responseData),
    };

    // 写入 JSON 格式（包含完整请求/响应信息）
    const logEntry = {
      provider,
      modelId,
      timestamp: getShanghaiTimeString(),
      url: safeLog.url,
      method: options?.method,
      headers: safeLog.headers,
      request: safeLog.request,
      response: safeLog.response,
      duration: options?.duration,
    };

    const logLine = JSON.stringify(logEntry, null, 2) + '\n---\n';
    fs.appendFileSync(filePath, logLine, 'utf-8');

    // 同时写入 api 日志（统一格式）
    writeToLogFile({
      type: 'ai_model_call',
      timestamp: getShanghaiTimeString(),
      provider,
      modelId,
      url: safeLog.url,
      method: options?.method,
      headers: safeLog.headers,
      request: safeLog.request,
      response: safeLog.response,
      duration: options?.duration,
    });
  } catch (error: any) {
    console.error(`[LogWriter] 写入 LLM 日志失败: ${error.message}`);
  }
}
