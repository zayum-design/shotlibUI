import * as fs from 'fs';
import * as path from 'path';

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

/** 获取当前日志目录(按日期分) */
function getLogDir(baseDir: string): string {
  const now = new Date();
  const dateStr = now
    .toLocaleDateString('zh-CN', { timeZone: 'Asia/Shanghai' })
    .replace(/\//g, '-');
  const logDir = path.join(process.cwd(), 'logs', baseDir, dateStr);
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

    // 写入 JSON 格式（包含完整请求/响应信息）
    const logEntry = {
      provider,
      modelId,
      timestamp: getShanghaiTimeString(),
      url: options?.url,
      method: options?.method,
      headers: options?.headers,
      request: requestData,
      response: responseData,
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
      url: options?.url,
      method: options?.method,
      headers: options?.headers,
      request: requestData,
      response: responseData,
      duration: options?.duration,
    });
  } catch (error: any) {
    console.error(`[LogWriter] 写入 LLM 日志失败: ${error.message}`);
  }
}
