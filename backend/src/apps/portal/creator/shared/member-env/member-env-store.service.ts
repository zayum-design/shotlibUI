/**
 * 会员配置存取服务
 *
 * - getValues:HTTP 拦截器 / 队列装饰器按 memberId 取覆盖表,进程内缓存 30s
 *   (保存即刷新本进程;多实例部署时其他实例最长 30s 后生效)
 * - saveValues:白名单过滤 + trim + 长度上限 + 枚举校验 + URL 校验(含收紧模式私网拦截)
 * - 日志只打键名,绝不打印值(密钥不落日志)
 */
import {
  BadRequestException,
  Injectable,
  Logger,
  OnModuleInit,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { isIP } from 'node:net';
import * as dnsPromises from 'node:dns/promises';
import { Repository } from 'typeorm';
import { CreatorMemberEnvSettingEntity } from './entities/creator-member-env-setting.entity';
import {
  MEMBER_ENV_ENUM_OPTIONS,
  MEMBER_ENV_URL_KEYS,
  MEMBER_ENV_VALUE_MAX_LENGTH,
  MEMBER_ENV_KEYS,
  isMemberEnvKey,
} from './member-env.keys';
import { setMemberEnvLoader } from './member-env.context';

/** 进程内缓存 TTL:会员保存后其他请求立即读本进程新值;多实例最长 30s 收敛 */
const CACHE_TTL_MS = 30_000;

interface CacheEntry {
  values: Record<string, string>;
  expiresAt: number;
}

@Injectable()
export class MemberEnvStoreService implements OnModuleInit {
  private readonly logger = new Logger(MemberEnvStoreService.name);
  private readonly cache = new Map<number, CacheEntry>();

  constructor(
    @InjectRepository(CreatorMemberEnvSettingEntity)
    private readonly repo: Repository<CreatorMemberEnvSettingEntity>,
  ) {}

  /** 注册 loader:队列装饰器经 loadMemberEnvValues() 异步取覆盖表(解耦 TypeORM) */
  onModuleInit(): void {
    setMemberEnvLoader((memberId) => this.getValues(memberId));
    this.logger.log(
      `[MemberEnv] 存取服务就绪(白名单 ${MEMBER_ENV_KEYS.length} 键,缓存 TTL ${CACHE_TTL_MS / 1000}s)`,
    );
  }

  /** 取会员覆盖表(带进程内缓存;查询失败向上抛,由调用方兜底) */
  async getValues(memberId: number): Promise<Record<string, string>> {
    const hit = this.cache.get(memberId);
    if (hit && hit.expiresAt > Date.now()) return hit.values;

    const row = await this.repo.findOne({ where: { member_id: memberId } });
    const values = this.normalizeStored(row?.values);
    this.cache.set(memberId, { values, expiresAt: Date.now() + CACHE_TTL_MS });
    return values;
  }

  /**
   * 保存会员覆盖表(全量替换;空串 = 删除该键覆盖)
   * 返回清洗后的实际保存值。校验失败抛 BadRequestException(带具体键名)。
   */
  async saveValues(
    memberId: number,
    rawValues: Record<string, unknown>,
  ): Promise<Record<string, string>> {
    const cleaned = await this.sanitizeValues(rawValues);

    const row = await this.repo.findOne({ where: { member_id: memberId } });
    if (row) {
      row.values = cleaned;
      await this.repo.save(row);
    } else {
      const created = this.repo.create({ member_id: memberId, values: cleaned });
      await this.repo.save(created);
    }

    // 保存即刷新本进程缓存(TTL 内的后续请求立刻读到新值)
    this.cache.set(memberId, { values: cleaned, expiresAt: Date.now() + CACHE_TTL_MS });
    this.logger.log(
      `[MemberEnv] 会员 ${memberId} 保存个人配置:${Object.keys(cleaned).join(',') || '(空,已全部清除)'}`,
    );
    return cleaned;
  }

  /** 保存后主动失效(保存接口已刷新,这里留给未来管理端清缓存用) */
  invalidate(memberId: number): void {
    this.cache.delete(memberId);
  }

  // -------------------------------------------------------------------------

  /** 库里存的值只保留白名单内字符串键(防旧数据/手工改库混入脏键) */
  private normalizeStored(raw: unknown): Record<string, string> {
    const out: Record<string, string> = {};
    if (!raw || typeof raw !== 'object') return out;
    for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
      if (isMemberEnvKey(key) && typeof value === 'string') {
        out[key] = value;
      }
    }
    return out;
  }

  /** 保存前的清洗与校验(异步:URL 键在收紧模式下要做 DNS 解析) */
  private async sanitizeValues(
    rawValues: Record<string, unknown>,
  ): Promise<Record<string, string>> {
    if (!rawValues || typeof rawValues !== 'object' || Array.isArray(rawValues)) {
      throw new BadRequestException('values 必须是对象');
    }

    const cleaned: Record<string, string> = {};
    for (const [key, rawValue] of Object.entries(rawValues)) {
      // 白名单外键直接忽略(不报错:前端可能带着旧版清单)
      if (!isMemberEnvKey(key)) continue;
      if (rawValue === undefined || rawValue === null) continue;
      if (typeof rawValue !== 'string') {
        throw new BadRequestException(`${key} 的值必须是字符串`);
      }
      const value = rawValue.trim();
      if (!value) continue; // 空串 = 删除覆盖,不落库
      if (value.length > MEMBER_ENV_VALUE_MAX_LENGTH) {
        throw new BadRequestException(`${key} 的值超过 ${MEMBER_ENV_VALUE_MAX_LENGTH} 字符`);
      }

      const enumOptions = MEMBER_ENV_ENUM_OPTIONS.get(key);
      if (enumOptions && !enumOptions.includes(value)) {
        throw new BadRequestException(`${key} 的取值须为:${enumOptions.join(' / ')}`);
      }

      if (MEMBER_ENV_URL_KEYS.has(key)) {
        this.assertValidUrl(key, value);
        if (process.env.SAAS_ALLOW_PRIVATE_URLS === 'false') {
          await this.assertPublicHost(key, value);
        }
      }

      cleaned[key] = value;
    }
    return cleaned;
  }

  /** URL 键基础校验:必须 http(s) 且可解析 */
  private assertValidUrl(key: string, value: string): void {
    let parsed: URL;
    try {
      parsed = new URL(value);
    } catch {
      throw new BadRequestException(`${key} 不是合法的 URL:${value}`);
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new BadRequestException(`${key} 必须以 http:// 或 https:// 开头`);
    }
  }

  /**
   * 收紧模式(SAAS_ALLOW_PRIVATE_URLS=false)下的私网拦截:
   * 主机名解析(含多记录)后任一地址落在私网/环回/链路本地段即拒绝。
   * IP 字面量直接判段;域名逐条解析。解析失败按非法处理(宁严勿松)。
   */
  private async assertPublicHost(key: string, value: string): Promise<void> {
    let hostname: string;
    try {
      hostname = new URL(value).hostname.toLowerCase();
    } catch {
      throw new BadRequestException(`${key} 不是合法的 URL`);
    }

    const isPrivateIp = (ip: string): boolean => {
      const version = isIP(ip);
      if (version === 4) {
        const [a, b] = ip.split('.').map(Number);
        return (
          a === 0 ||
          a === 10 ||
          a === 127 ||
          (a === 100 && b >= 64 && b <= 127) || // CGNAT
          (a === 169 && b === 254) || // 链路本地
          (a === 172 && b >= 16 && b <= 31) ||
          (a === 192 && b === 168)
        );
      }
      if (version === 6) {
        const lower = ip.toLowerCase();
        return (
          lower === '::1' ||
          lower === '::' ||
          lower.startsWith('fe80') ||
          lower.startsWith('fc') ||
          lower.startsWith('fd') ||
          lower.startsWith('::ffff:127.') ||
          lower.startsWith('::ffff:10.') ||
          lower.startsWith('::ffff:192.168.') ||
          lower.startsWith('::ffff:169.254')
        );
      }
      return true; // 非法地址按私有处理
    };

    if (isIP(hostname.replace(/^\[|\]$/g, ''))) {
      const ip = hostname.replace(/^\[|\]$/g, '');
      if (isPrivateIp(ip)) {
        throw new BadRequestException(
          `${key} 不允许指向内网/本机地址(平台已开启公网地址限制)`,
        );
      }
      return;
    }

    let addresses: Array<{ address: string }> = [];
    try {
      addresses = await dnsPromises.lookup(hostname, { all: true, verbatim: true });
    } catch {
      throw new BadRequestException(`${key} 的主机名无法解析:${hostname}`);
    }
    if (addresses.length === 0 || addresses.some((a) => isPrivateIp(a.address))) {
      throw new BadRequestException(
        `${key} 不允许指向内网/本机地址(平台已开启公网地址限制)`,
      );
    }
  }
}
