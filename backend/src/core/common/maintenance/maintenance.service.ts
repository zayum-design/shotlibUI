/**
 * 升级维护模式(数据保护机制)
 *
 * 目标:部署升级前把所有用户安全停下来,避免"升级瞬间打断保存"与
 * "旧标签页旧状态覆盖新数据"两类事故。
 *
 * 机制:
 * - 锁文件 backend/maintenance.lock 存在 = 维护中(部署脚本创建/删除,
 *   无需重启进程,每请求检查带 3s 缓存)
 * - 维护中:除白名单(维护状态查询)外的所有 /api 请求返回
 *   503 { success:false, code:'MAINTENANCE' },前端据此弹全屏升级遮罩
 * - 活跃统计:内存 Map 记录最近请求的客户端 IP(排除状态查询本身),
 *   "最近 150 秒内有请求"视为在线;部署脚本轮询状态接口等待无人
 */
import * as fs from 'fs';
import * as path from 'path';

const LOCK_FILE = path.join(process.cwd(), 'maintenance.lock');
const STATUS_PATH = '/api/maintenance/status';
/** 活跃判定窗口:前端自动保存/操作周期远小于该值,开着页面不操作也会被遮罩拦住 */
const ACTIVE_WINDOW_MS = 150 * 1000;
/** 锁文件存在性检查缓存(避免每请求都 stat) */
const LOCK_CACHE_MS = 3000;

/** ip -> 最后请求时间 */
const lastSeenByIp = new Map<string, number>();

let lockCachedAt = 0;
let lockCachedValue = false;

/** 是否处于维护模式(带缓存) */
export function isMaintenanceMode(): boolean {
  const now = Date.now();
  if (now - lockCachedAt > LOCK_CACHE_MS) {
    lockCachedAt = now;
    try {
      lockCachedValue = fs.existsSync(LOCK_FILE);
    } catch {
      lockCachedValue = false;
    }
  }
  return lockCachedValue;
}

/** 强制刷新缓存(状态接口用,保证脚本 touch 后立刻可见) */
export function refreshMaintenanceLock(): boolean {
  lockCachedAt = 0;
  return isMaintenanceMode();
}

/**
 * 记录一次客户端活跃。排除两类请求:
 * - 状态查询(防止前端轮询把"等待无人"卡死)
 * - 健康探活(/api/health,nginx/拨测会周期请求)
 *
 * 关键:维护期间不再记录新活跃——旧 JS 页面的轮询被 503 拒绝后仍会重试,
 * 若持续续期活跃计数,"等待无人"永不收敛。维护开始后计数冻结,只等存量
 * 活跃按窗口(150s)自然过期,等待必定收敛。
 */
export function trackActivity(ip: string, url: string): void {
  if (url.startsWith(STATUS_PATH)) return;
  if (url.startsWith('/api/health')) return;
  if (isMaintenanceMode()) return; // 维护期间冻结计数
  lastSeenByIp.set(ip, Date.now());
}

/** 强制下线:清空活跃计数(部署等待超时后由脚本调用,或人工应急处置) */
export function forceOffline(): number {
  const cleared = lastSeenByIp.size;
  lastSeenByIp.clear();
  return cleared;
}

/** 当前活跃连接数(窗口内有请求的独立 IP) */
export function getActiveConnectionCount(): number {
  const now = Date.now();
  let count = 0;
  for (const [ip, ts] of lastSeenByIp) {
    if (now - ts > ACTIVE_WINDOW_MS) {
      lastSeenByIp.delete(ip);
    } else {
      count++;
    }
  }
  return count;
}

/** 维护状态(状态接口返回体) */
export function getMaintenanceStatus() {
  return {
    maintenance: refreshMaintenanceLock(),
    activeConnections: getActiveConnectionCount(),
    activeIps: getActiveIpList(),
    serverTime: new Date().toISOString(),
  };
}

/** 窗口内活跃的 IP 列表(定位谁还在线) */
export function getActiveIpList(): string[] {
  const now = Date.now();
  const ips: string[] = [];
  for (const [ip, ts] of lastSeenByIp) {
    if (now - ts <= ACTIVE_WINDOW_MS) ips.push(ip);
  }
  return ips;
}

/** 白名单:维护中仍放行的路径(状态查询 + 强制下线指令) */
export function isMaintenanceWhitelisted(url: string): boolean {
  return url.startsWith(STATUS_PATH) || url.startsWith('/api/maintenance/force-offline');
}

/** 维护响应体 */
export function maintenanceResponseBody() {
  return {
    success: false,
    code: 'MAINTENANCE',
    message: '系统升级维护中,所有功能已暂停,请稍候…您的数据已受保护,请勿关闭页面',
  };
}
