/**
 * 会员配置上下文(AsyncLocalStorage)
 *
 * 作用:让所有「厂商 Key / OSS / ComfyUI / IR 后端」的读取点通过 getMemberEnvValue()
 * 在同一份代码下同时支持「平台 env 口径」与「会员个人口径」:
 * - 无会员上下文(非 SaaS / 定时健康检查 / 后台清理 / 未登录公开接口)→ process.env(现状口径,零行为变化)
 * - 有会员上下文且键在白名单 → 该会员自己的值(严格自备,不回退 env)
 * - 有会员上下文但键不在白名单 → process.env(系统键不可被会员覆盖)
 *
 * 上下文只在 SAAS_MODE=true 时由两处入口挂载:
 * 1. MemberEnvInterceptor(HTTP 请求,守卫写入 request.user 后)
 * 2. @ProcessorsInMemberEnv()(Bull 队列 handler,按 job.data.memberId 重建)
 *
 * ALS 实例挂 globalThis(符号共享):ComfyUI 适配器经 adapter-init 的 require 动态加载,
 * 可能产生模块双副本,符号注册保证两边拿到同一个 AsyncLocalStorage 实例。
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { MEMBER_ENV_KEY_SET } from './member-env.keys';

/** 当前会员的覆盖表 */
export interface MemberEnvScope {
  memberId: number;
  values: Record<string, string>;
}

const MEMBER_ENV_ALS_SYMBOL = Symbol.for('shotlib.memberEnvAls');

type GlobalWithAls = typeof globalThis & {
  [MEMBER_ENV_ALS_SYMBOL]?: AsyncLocalStorage<MemberEnvScope>;
};

/** 模块级单例(globalThis 符号共享,防动态加载副本分叉) */
const memberEnvAls: AsyncLocalStorage<MemberEnvScope> =
  ((globalThis as GlobalWithAls)[MEMBER_ENV_ALS_SYMBOL] ??=
    new AsyncLocalStorage<MemberEnvScope>());

/** SaaS 模式开关(env 配置,修改需重启) */
export function isSaasMode(): boolean {
  return process.env.SAAS_MODE === 'true';
}

/** 内网地址开关:默认允许(true);设 false 时保存校验只收公网地址 */
export function allowPrivateUrls(): boolean {
  return process.env.SAAS_ALLOW_PRIVATE_URLS !== 'false';
}

/** 当前是否存在会员上下文 */
export function hasMemberEnvContext(): boolean {
  return memberEnvAls.getStore() !== undefined;
}

/** 当前会员 id(无上下文返回 null) */
export function currentMemberId(): number | null {
  return memberEnvAls.getStore()?.memberId ?? null;
}

/**
 * 在会员上下文内执行 fn(同步注入;fn 返回的 promise/observable 的后续异步延续自动继承上下文)
 */
export function runWithMemberEnv<T>(scope: MemberEnvScope, fn: () => T): T {
  return memberEnvAls.run(scope, fn);
}

/**
 * 统一配置读取出口——所有「会员可自备配置」的读取点都应改走本函数:
 * - 无会员上下文 → process.env[key](现状口径)
 * - 有上下文 + 白名单键 → 会员自己的值(严格自备,空串表示未填)
 * - 有上下文 + 非白名单键 → process.env[key](系统键不可覆盖)
 */
export function getMemberEnvValue(key: string): string {
  const scope = memberEnvAls.getStore();
  if (!scope || !MEMBER_ENV_KEY_SET.has(key)) {
    return process.env[key] || '';
  }
  return scope.values[key] ?? '';
}

// ---------------------------------------------------------------------------
// 覆盖表加载器注入
//
// 上下文工具是纯函数(不能注入 TypeORM 仓储),队列装饰器/HTTP 拦截器需要按
// memberId 异步取该会员的覆盖表 → 由 MemberEnvStoreService 在 onModuleInit 时
// 注册 loader(setAuthNavigate 同款注入模式,避免循环依赖)。
// ---------------------------------------------------------------------------

type MemberEnvValuesLoader = (memberId: number) => Promise<Record<string, string>>;

let memberEnvLoader: MemberEnvValuesLoader | null = null;

/** 由 MemberEnvStoreService 注册;失败兜底返回空表,不影响主流程 */
export function setMemberEnvLoader(loader: MemberEnvValuesLoader | null): void {
  memberEnvLoader = loader;
}

/** 按 memberId 取覆盖表(loader 未注册/查询失败时返回空表) */
export async function loadMemberEnvValues(
  memberId: number,
): Promise<Record<string, string>> {
  if (!memberEnvLoader) return {};
  try {
    return (await memberEnvLoader(memberId)) || {};
  } catch {
    return {};
  }
}
