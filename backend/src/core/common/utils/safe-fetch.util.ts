import { BadRequestException } from '@nestjs/common';
import * as dns from 'dns';
import * as net from 'net';

/**
 * SSRF 防护工具（安全修复）
 * 所有服务端代用户抓取外部 URL 的场景（音频代理、视频合成、剪映导出、扩图参考图等）
 * 必须经过本工具校验：协议白名单 + DNS 解析后拒绝私网/环回/链路本地地址 + 禁止跟随重定向。
 */

const blockListV4 = new net.BlockList();
// IPv4 私网/保留段
blockListV4.addSubnet('0.0.0.0', 8, 'ipv4');
blockListV4.addSubnet('10.0.0.0', 8, 'ipv4');
blockListV4.addSubnet('100.64.0.0', 10, 'ipv4');
blockListV4.addSubnet('127.0.0.0', 8, 'ipv4');
blockListV4.addSubnet('169.254.0.0', 16, 'ipv4');
blockListV4.addSubnet('172.16.0.0', 12, 'ipv4');
blockListV4.addSubnet('192.168.0.0', 16, 'ipv4');

const blockListV6 = new net.BlockList();
// IPv6 保留段（环回/唯一本地/链路本地）。
// 注意：绝不能把 ::ffff:0:0/96（IPv4-mapped 全段）加入本表——Node 的 BlockList.check
// 会把 IPv4 输入归一化为 IPv4-mapped 形式再比较，该段会命中所有 IPv4 地址
// （Node 22 实测 check('8.8.8.8') === true），导致一切域名 URL 被误判为内网地址。
// IPv4-mapped 形式的内网地址（如 [::ffff:10.0.0.5]）由 isBlockedIp 拆解后按 IPv4 校验。
blockListV6.addSubnet('::1', 128, 'ipv6');
blockListV6.addSubnet('fc00::', 7, 'ipv6');
blockListV6.addSubnet('fe80::', 10, 'ipv6');

/** 将 IPv6 字面量归一化为 WHATWG URL 紧凑形式（如 0:0:0:0:0:FFFF:0A00:0005 → ::ffff:a00:5） */
function normalizeIPv6(ip: string): string {
  try {
    return new URL(`http://[${ip}]/`).hostname.replace(/^\[|\]$/g, '');
  } catch {
    return ip;
  }
}

/** IPv4-mapped IPv6（::ffff:aabb:ccdd 紧凑形式）拆出对应的 IPv4 点分地址 */
function mappedIPv4Of(ipv6: string): string | null {
  const m = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(ipv6);
  if (!m) return null;
  const hi = parseInt(m[1], 16);
  const lo = parseInt(m[2], 16);
  return `${(hi >> 8) & 255}.${hi & 255}.${(lo >> 8) & 255}.${lo & 255}`;
}

/** 校验 IP 是否落在私网/环回/链路本地等保留段 */
export function isBlockedIp(ip: string): boolean {
  try {
    if (net.isIP(ip) === 6) {
      const normalized = normalizeIPv6(ip);
      const v4 = mappedIPv4Of(normalized);
      if (v4) return blockListV4.check(v4, 'ipv4');
      return blockListV6.check(normalized, 'ipv6');
    }
    return blockListV4.check(ip, 'ipv4');
  } catch {
    return true;
  }
}

/**
 * 校验外部 URL 是否安全可抓取：
 * - 仅允许 http/https 协议
 * - 域名解析出的所有地址（含字面 IP）均不得落在私网/环回/链路本地段（如 169.254.169.254 云元数据）
 */
export async function assertSafeExternalUrl(rawUrl: string): Promise<URL> {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new BadRequestException('非法的 URL');
  }

  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new BadRequestException('仅允许 http/https 协议的 URL');
  }

  const hostname = url.hostname.replace(/^\[|\]$/g, ''); // IPv6 字面量去方括号
  if (net.isIP(hostname)) {
    if (isBlockedIp(hostname)) {
      throw new BadRequestException('禁止访问内网/保留地址');
    }
    return url;
  }

  let addresses: { address: string }[];
  try {
    addresses = await dns.promises.lookup(hostname, { all: true });
  } catch {
    throw new BadRequestException('URL 域名无法解析');
  }
  if (addresses.length === 0) {
    throw new BadRequestException('URL 域名无法解析');
  }
  for (const { address } of addresses) {
    if (isBlockedIp(address)) {
      throw new BadRequestException('禁止访问内网/保留地址');
    }
  }
  return url;
}

export interface SafeFetchOptions {
  timeoutMs?: number;
  maxSizeBytes?: number;
}

/**
 * 安全抓取：assertSafeExternalUrl 校验 + 禁止跟随重定向（重定向可绕过 IP 校验）+ 超时与大小上限。
 * 3xx 响应直接抛错；调用方如需支持重定向，应读取 Location 后重新走本函数校验。
 */
export async function safeFetch(
  url: string,
  init: RequestInit = {},
  options: SafeFetchOptions = {},
): Promise<Response> {
  await assertSafeExternalUrl(url);

  const timeoutMs = options.timeoutMs ?? 30_000;
  const maxSizeBytes = options.maxSizeBytes ?? 100 * 1024 * 1024; // 默认 100MB
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetch(url, {
      ...init,
      redirect: 'error',
      signal: controller.signal,
    });

    const contentLength = Number(response.headers.get('content-length') || 0);
    if (contentLength > maxSizeBytes) {
      throw new BadRequestException('目标资源超出大小限制');
    }
    return response;
  } catch (error) {
    const err = error as {
      name?: string;
      cause?: { code?: string };
      message?: string;
    };
    if (err.name === 'AbortError') {
      throw new BadRequestException('抓取目标资源超时');
    }
    if (
      err.cause?.code === 'UND_ERR_REDIRECT' ||
      err.message?.includes('redirect')
    ) {
      throw new BadRequestException('目标资源禁止重定向');
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}
