import { isBlockedIp } from './safe-fetch.util';

/**
 * isBlockedIp 回归测试（离线，不发网络请求）。
 * 背景：曾因把 ::ffff:0:0/96（IPv4-mapped 全段）加入 BlockList，
 * 导致所有 IPv4 地址（含公网域名解析结果）被误判为内网地址，
 * 线上成片合成/剪映导出等 safeFetch 场景全部报「禁止访问内网/保留地址」。
 */
describe('safe-fetch isBlockedIp', () => {
  describe('公网地址不拦截', () => {
    it.each([
      '8.8.8.8', // 公共 DNS
      '39.103.20.91', // 阿里云 OSS（线上合成报错时的真实目标）
      '114.112.25.255',
    ])('IPv4 %s → false', (ip) => {
      expect(isBlockedIp(ip)).toBe(false);
    });

    it('公网 IPv6 2001:4860:4860::8888 → false', () => {
      expect(isBlockedIp('2001:4860:4860::8888')).toBe(false);
    });
  });

  describe('私网/保留 IPv4 拦截', () => {
    it.each([
      '10.0.0.5', // A 类私网
      '172.16.0.1', // B 类私网下限
      '172.31.255.255', // B 类私网上限
      '192.168.1.1', // C 类私网
      '127.0.0.1', // 环回
      '100.64.1.1', // CGN（运营商级 NAT）
      '169.254.169.254', // 云元数据服务（SSRF 高危目标）
      '0.1.2.3', // 0.0.0.0/8 保留段
    ])('IPv4 %s → true', (ip) => {
      expect(isBlockedIp(ip)).toBe(true);
    });
  });

  describe('保留 IPv6 拦截', () => {
    it.each([
      '::1', // 环回
      'fe80::1', // 链路本地
      'fd12::1', // 唯一本地（fc00::/7）
    ])('IPv6 %s → true', (ip) => {
      expect(isBlockedIp(ip)).toBe(true);
    });
  });

  describe('IPv4-mapped IPv6（防 SSRF 绕过）', () => {
    it.each([
      '::ffff:10.0.0.5', // 点分十进制写法 → 私网
      '::ffff:7f00:1', // 十六进制紧凑写法 → 127.0.0.1
      '0:0:0:0:0:ffff:0a00:0005', // 全写法 → 10.0.0.5
      '::FFFF:A00:5', // 大写十六进制 → 10.0.0.5
    ])('%s → true', (ip) => {
      expect(isBlockedIp(ip)).toBe(true);
    });

    it.each([
      '::ffff:8.8.8.8', // 点分十进制写法 → 公网
      '::ffff:808:808', // 十六进制紧凑写法 → 8.8.8.8
    ])('%s → false（mapped 公网地址不拦截）', (ip) => {
      expect(isBlockedIp(ip)).toBe(false);
    });
  });
});
