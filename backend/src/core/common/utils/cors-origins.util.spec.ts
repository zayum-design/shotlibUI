/**
 * CORS 白名单工具单测(2026-10-25 局域网访问修复)
 * 覆盖:私网 origin 放行 / 公网与陌生域名拒绝 / env 白名单优先 / 边界私网段
 */
import { getAllowedCorsOrigins, isAllowedCorsOrigin, isPrivateNetworkOrigin } from './cors-origins.util';

describe('cors-origins.util', () => {
  const savedEnv = { ...process.env };

  afterEach(() => {
    process.env.NODE_ENV = savedEnv.NODE_ENV;
    process.env.CORS_ALLOWED_ORIGINS = savedEnv.CORS_ALLOWED_ORIGINS;
  });

  describe('isPrivateNetworkOrigin', () => {
    it('放行 RFC1918 私网段与回环地址(含端口)', () => {
      expect(isPrivateNetworkOrigin('http://192.168.3.213:5176')).toBe(true);
      expect(isPrivateNetworkOrigin('http://192.168.0.1')).toBe(true);
      expect(isPrivateNetworkOrigin('http://10.0.0.5:3000')).toBe(true);
      expect(isPrivateNetworkOrigin('http://172.16.0.1')).toBe(true);
      expect(isPrivateNetworkOrigin('http://172.31.255.255:80')).toBe(true);
      expect(isPrivateNetworkOrigin('http://127.0.0.1:8080')).toBe(true);
    });

    it('放行 localhost 与 *.local(mDNS)与 IPv6 回环', () => {
      expect(isPrivateNetworkOrigin('http://localhost:5176')).toBe(true);
      expect(isPrivateNetworkOrigin('https://my-macbook.local:5177')).toBe(true);
      expect(isPrivateNetworkOrigin('http://[::1]:3002')).toBe(true);
    });

    it('拒绝公网 IP 与私网段边界外的地址', () => {
      expect(isPrivateNetworkOrigin('http://8.8.8.8:5176')).toBe(false);
      expect(isPrivateNetworkOrigin('http://172.32.0.1')).toBe(false); // 172.16-31 之外
      expect(isPrivateNetworkOrigin('http://172.15.0.1')).toBe(false);
      expect(isPrivateNetworkOrigin('http://192.169.0.1')).toBe(false);
      expect(isPrivateNetworkOrigin('http://11.0.0.1')).toBe(false);
      expect(isPrivateNetworkOrigin('http://999.1.1.1')).toBe(false); // 非法段
    });

    it('拒绝公网域名与非 http(s) 协议或畸形输入', () => {
      expect(isPrivateNetworkOrigin('https://evil.com')).toBe(false);
      expect(isPrivateNetworkOrigin('https://creator.shotlib.com')).toBe(false);
      expect(isPrivateNetworkOrigin('ftp://192.168.1.1')).toBe(false);
      expect(isPrivateNetworkOrigin('192.168.1.1:5176')).toBe(false); // 缺协议
      expect(isPrivateNetworkOrigin('')).toBe(false);
      expect(isPrivateNetworkOrigin('http://')).toBe(false);
    });
  });

  describe('isAllowedCorsOrigin(production 模式)', () => {
    beforeEach(() => {
      process.env.NODE_ENV = 'production';
      delete process.env.CORS_ALLOWED_ORIGINS;
    });

    it('env 白名单精确匹配优先', () => {
      process.env.CORS_ALLOWED_ORIGINS = 'https://custom.example.com';
      expect(isAllowedCorsOrigin('https://custom.example.com')).toBe(true);
      expect(isAllowedCorsOrigin('https://other.example.com')).toBe(false);
    });

    it('生产默认白名单含 shotlib.com 域名', () => {
      expect(isAllowedCorsOrigin('https://creator.shotlib.com')).toBe(true);
    });

    it('私网 origin 兜底放行(局域网多设备访问)', () => {
      expect(isAllowedCorsOrigin('http://192.168.3.213:5176')).toBe(true);
    });

    it('公网陌生域名仍拒绝', () => {
      expect(isAllowedCorsOrigin('https://evil.com')).toBe(false);
    });
  });

  describe('isAllowedCorsOrigin(development 模式)', () => {
    it('开发环境全放行', () => {
      process.env.NODE_ENV = 'development';
      expect(isAllowedCorsOrigin('https://anything.example.com')).toBe(true);
    });
  });

  describe('getAllowedCorsOrigins', () => {
    it('env 优先于默认白名单,并按逗号拆分去空格', () => {
      process.env.NODE_ENV = 'production';
      process.env.CORS_ALLOWED_ORIGINS = 'http://a.com, http://b.com ,';
      expect(getAllowedCorsOrigins()).toEqual(['http://a.com', 'http://b.com']);
    });
  });
});
