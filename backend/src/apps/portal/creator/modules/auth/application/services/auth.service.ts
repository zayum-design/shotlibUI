import {
  Injectable,
  Logger,
  OnModuleInit,
  UnauthorizedException,
  ConflictException,
  BadRequestException,
  InternalServerErrorException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { JwtService } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';
import * as bcrypt from 'bcrypt';
import { CreatorMemberEntity } from '../../entities/member.entity';
import { ChangePasswordDto, CreateMemberDto, LoginDto } from '../dto/auth.dto';
import {
  resolveJwtExpiresInSeconds,
  secondsToMs,
} from '@core/auth/jwt.config';

/** 默认超级管理员账号（uid=1）：用户名 admin / 密码 ***REMOVED*** */
const DEFAULT_ADMIN_USERNAME = 'admin';
const DEFAULT_ADMIN_PASSWORD = '***REMOVED***';

/** bcrypt 成本因子（10 ≈ 60~100ms，开源版自建部署无需更高） */
const BCRYPT_ROUNDS = 10;

/** uid=1 固定为超级管理员 */
const SUPER_ADMIN_UID = 1;

/**
 * 用户名不存在时用于「假比对」的固定哈希：
 * 让「用户不存在」与「密码错误」的耗时接近，避免通过响应时间枚举用户名。
 * 该哈希对应明文 "password"，仅用于耗时对齐，不构成任何凭据。
 */
const DUMMY_PASSWORD_HASH =
  '$2b$10$N9qo8uLOickgx2ZMRZoMyeIjZAgcfl7p92ldGxad68LJZdL17lhWy';

/** 对外暴露的会员资料（不含密码哈希） */
export interface MemberProfile {
  id: number;
  username: string;
  isSuperAdmin: boolean;
  status: string;
  createdAt: string | null;
}

/** 登录成功后返回的会话信息 */
export interface LoginResult {
  token: string;
  expiresAt: number;
  member: MemberProfile;
}

/** 守卫校验 token 后得到的会话主体 */
export interface MemberSession {
  id: number;
  username: string;
  isSuperAdmin: boolean;
}

@Injectable()
export class AuthService implements OnModuleInit {
  private readonly logger = new Logger(AuthService.name);

  /** 种子幂等锁：并发调用只执行一次，失败后允许重试 */
  private seedPromise: Promise<void> | null = null;

  constructor(
    @InjectRepository(CreatorMemberEntity)
    private readonly memberRepo: Repository<CreatorMemberEntity>,
    private readonly jwtService: JwtService,
    private readonly configService: ConfigService,
  ) {}

  /**
   * 启动时确保 uid=1 超级管理员存在。
   * 表结构由 TypeORM synchronize 自动建；生产若关闭同步需先手工建表（缺表时只告警不阻断启动）。
   */
  async onModuleInit(): Promise<void> {
    try {
      await this.ensureSeedAdmin();
    } catch (error) {
      this.logger.error(
        `[MemberSeed] 初始化超级管理员失败：${(error as Error)?.message}。` +
          '若提示 relation "creator_members" does not exist，请确认 DB_SYNCHRONIZE=true 或手工建表。',
      );
    }
  }

  /** 幂等创建/校正 uid=1 超级管理员（用户名 admin / 密码 ***REMOVED***） */
  async ensureSeedAdmin(): Promise<void> {
    if (!this.seedPromise) {
      this.seedPromise = this.doEnsureSeedAdmin().catch((error) => {
        // 失败后清空锁，允许后续调用（如登录时）重试
        this.seedPromise = null;
        throw error;
      });
    }
    return this.seedPromise;
  }

  private async doEnsureSeedAdmin(): Promise<void> {
    const username =
      this.configService.get<string>('OSS_ADMIN_USERNAME') ||
      DEFAULT_ADMIN_USERNAME;
    const password =
      this.configService.get<string>('OSS_ADMIN_PASSWORD') ||
      DEFAULT_ADMIN_PASSWORD;

    let admin = await this.memberRepo.findOne({ where: { id: SUPER_ADMIN_UID } });

    if (!admin) {
      admin = this.memberRepo.create({
        id: SUPER_ADMIN_UID,
        username,
        password_hash: await bcrypt.hash(password, BCRYPT_ROUNDS),
        is_super_admin: true,
        status: 'active',
      });
      await this.memberRepo.save(admin);
      this.logger.log(
        `[MemberSeed] 已创建超级管理员 uid=${SUPER_ADMIN_UID} username=${username}`,
      );
      return;
    }

    // 已存在：只校正超管标记/账号状态，**不覆盖密码**
    // （会员可在「我的 → 修改密码」自助改密；密码以库为准，
    //   OSS_ADMIN_PASSWORD 仅作为「首次创建时的初始密码」）
    let changed = false;
    if (admin.username !== username) {
      admin.username = username;
      changed = true;
    }
    if (!admin.is_super_admin) {
      admin.is_super_admin = true;
      changed = true;
    }
    if (admin.status !== 'active') {
      admin.status = 'active';
      changed = true;
    }
    if (changed) {
      await this.memberRepo.save(admin);
      this.logger.log('[MemberSeed] 已校正超级管理员账号属性');
    }
    // 配置的初始密码与库中密码不一致：只告警不重置（避免覆盖用户自助改密）
    if (!(await bcrypt.compare(password, admin.password_hash))) {
      this.logger.warn(
        '[MemberSeed] 超级管理员当前密码与 OSS_ADMIN_PASSWORD 配置不一致（以库中密码为准，可自助修改）',
      );
    }
  }

  /** 用户名 + 密码登录（无注册入口，账号由超级管理员添加） */
  async login(dto: LoginDto): Promise<LoginResult> {
    // 种子失败不阻断登录（下面查库会给出真实错误）
    await this.ensureSeedAdmin().catch(() => undefined);

    const member = await this.memberRepo.findOne({
      where: { username: dto.username },
    });

    if (!member) {
      // 假比对：对齐耗时，避免通过响应时间枚举用户名
      await bcrypt.compare(dto.password, DUMMY_PASSWORD_HASH).catch(() => false);
      throw new UnauthorizedException('用户名或密码错误');
    }

    if (member.status !== 'active') {
      throw new UnauthorizedException('账号已被禁用，请联系管理员');
    }

    const matched = await bcrypt
      .compare(dto.password, member.password_hash)
      .catch(() => false);
    if (!matched) {
      throw new UnauthorizedException('用户名或密码错误');
    }

    const expiresInSeconds = resolveJwtExpiresInSeconds(this.configService);
    const token = await this.jwtService.signAsync(
      { sub: member.id, scope: 'member' },
      { expiresIn: expiresInSeconds },
    );

    this.logger.log(`[Auth] 会员登录成功 uid=${member.id} username=${member.username}`);

    return {
      token,
      expiresAt: Date.now() + secondsToMs(expiresInSeconds),
      member: this.toProfile(member),
    };
  }

  /**
   * 校验 token 并返回会话主体。
   * 每次请求都回查一次会员行（单条主键查询）：账号被禁用/删除后立即失效，
   * 不必等 token 自然过期。
   */
  async validateToken(token: string): Promise<MemberSession | null> {
    let payload: { sub?: number; scope?: string };
    try {
      payload = await this.jwtService.verifyAsync(token);
    } catch {
      return null;
    }

    // 仅接受会员会话票据（手机扫码票据 scope=mobile-view 不可用于常规接口）
    if (!payload?.sub || payload.scope !== 'member') return null;

    const member = await this.memberRepo.findOne({
      where: { id: Number(payload.sub) },
    });
    if (!member || member.status !== 'active') return null;

    return {
      id: member.id,
      username: member.username,
      isSuperAdmin: member.is_super_admin,
    };
  }

  /** 取当前登录会员资料 */
  async getProfile(memberId: number): Promise<MemberProfile> {
    const member = await this.memberRepo.findOne({ where: { id: memberId } });
    if (!member) {
      throw new UnauthorizedException('登录状态已失效，请重新登录');
    }
    return this.toProfile(member);
  }

  /** 会员列表（超级管理员） */
  async listMembers(): Promise<MemberProfile[]> {
    const rows = await this.memberRepo.find({ order: { id: 'ASC' } });
    return rows.map((row) => this.toProfile(row));
  }

  /**
   * 当前登录会员修改自己的密码
   * 校验原密码 → 写入新哈希；不改用户名/角色/状态。
   */
  async changePassword(memberId: number, dto: ChangePasswordDto): Promise<void> {
    const member = await this.memberRepo.findOne({ where: { id: memberId } });
    if (!member) {
      throw new UnauthorizedException('登录状态已失效，请重新登录');
    }

    const matched = await bcrypt
      .compare(dto.oldPassword, member.password_hash)
      .catch(() => false);
    if (!matched) {
      throw new BadRequestException('原密码不正确');
    }
    if (dto.oldPassword === dto.newPassword) {
      throw new BadRequestException('新密码不能与原密码相同');
    }

    member.password_hash = await bcrypt.hash(dto.newPassword, BCRYPT_ROUNDS);
    await this.memberRepo.save(member);
    this.logger.log(`[Auth] 会员修改密码成功 uid=${member.id}`);
  }

  /**
   * 添加会员（超级管理员）
   * uid 按 max(id)+1 分配；并发创建撞号时重试（唯一键冲突 → 重新取号）。
   */
  async createMember(dto: CreateMemberDto): Promise<MemberProfile> {
    const duplicated = await this.memberRepo.findOne({
      where: { username: dto.username },
    });
    if (duplicated) {
      throw new ConflictException('用户名已存在');
    }

    const passwordHash = await bcrypt.hash(dto.password, BCRYPT_ROUNDS);

    for (let attempt = 0; attempt < 5; attempt++) {
      const nextId = (await this.nextMemberId()) ?? SUPER_ADMIN_UID + 1;
      const member = this.memberRepo.create({
        id: nextId,
        username: dto.username,
        password_hash: passwordHash,
        is_super_admin: false,
        status: 'active',
      });
      try {
        await this.memberRepo.save(member);
        this.logger.log(
          `[Auth] 超级管理员添加会员成功 uid=${member.id} username=${member.username}`,
        );
        return this.toProfile(member);
      } catch (error) {
        // 23505 = unique_violation：uid 或 username 撞号，重试
        const code = (error as { code?: string })?.code;
        if (code === '23505' && attempt < 4) {
          this.logger.warn(
            `[Auth] 添加会员 uid 撞号，重试（第 ${attempt + 2} 次）`,
          );
          continue;
        }
        this.logger.error(
          `[Auth] 添加会员失败：${(error as Error)?.message}`,
        );
        throw new InternalServerErrorException('添加会员失败，请稍后重试');
      }
    }

    throw new InternalServerErrorException('添加会员失败，请稍后重试');
  }

  /** 下一个可用 uid（max(id)+1） */
  private async nextMemberId(): Promise<number | null> {
    const raw = await this.memberRepo
      .createQueryBuilder('m')
      .select('MAX(m.id)', 'max')
      .getRawOne<{ max: string | null }>();
    const max = raw?.max == null ? null : Number(raw.max);
    if (max == null || Number.isNaN(max)) return null;
    return max + 1;
  }

  private toProfile(member: CreatorMemberEntity): MemberProfile {
    return {
      id: member.id,
      username: member.username,
      isSuperAdmin: !!member.is_super_admin,
      status: member.status,
      createdAt: member.created_at ? new Date(member.created_at).toISOString() : null,
    };
  }
}
