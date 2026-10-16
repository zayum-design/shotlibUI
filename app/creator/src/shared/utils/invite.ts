/**
 * 邀请码捕获与保留：邀请链接形如 https://<域名>/?invite=ABC123。
 * App 启动时捕获一次并存 localStorage（用户可能关掉页面隔天再注册），
 * 注册成功后清除。
 */
const KEY = 'sl_invite_code';
/** 本次会话刚捕获到邀请码的标记：仅此时自动切注册 Tab，陈旧码不干扰登录入口 */
const FRESH_KEY = 'sl_invite_code_fresh';

/** URL 带合法 ?invite= 参数时持久化（大写归一） */
export function captureInviteCode(): void {
  try {
    const code = new URLSearchParams(window.location.search).get('invite');
    if (code && /^[A-Za-z0-9]{4,16}$/.test(code)) {
      localStorage.setItem(KEY, code.toUpperCase());
      sessionStorage.setItem(FRESH_KEY, '1');
    }
  } catch {
    // localStorage 不可用（隐私模式等）时静默降级：本次注册不带码
  }
}

/** 读取并消费「本次会话新捕获」标记（一次性） */
export function consumeFreshInviteCode(): boolean {
  try {
    if (sessionStorage.getItem(FRESH_KEY)) {
      sessionStorage.removeItem(FRESH_KEY);
      return true;
    }
  } catch {
    // 静默降级
  }
  return false;
}

export function getStoredInviteCode(): string {
  try {
    return localStorage.getItem(KEY) || '';
  } catch {
    return '';
  }
}

export function clearInviteCode(): void {
  try {
    localStorage.removeItem(KEY);
    sessionStorage.removeItem(FRESH_KEY);
  } catch {
    // 同上，静默降级
  }
}
