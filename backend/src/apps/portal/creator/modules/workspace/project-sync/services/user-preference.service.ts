import {
  Injectable,
  NotFoundException,
  ConflictException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { CreatorUserPreferenceEntity } from '../entities/creator-user-preference.entity';
import { CreatorAgreementEntity } from '../entities/creator-agreement.entity';
import {
  SaveUserPreferenceDto,
  CreateAgreementDto,
  UpdateAgreementDto,
} from '../dto/project-sync.dto';
import { ProjectSyncCacheService } from '../project-sync.cache.service';

/**
 * 用户偏好与协议服务
 * 处理用户偏好设置、协议管理和签署状态
 */
@Injectable()
export class UserPreferenceService {
  constructor(
    @InjectRepository(CreatorUserPreferenceEntity)
    private preferenceRepo: Repository<CreatorUserPreferenceEntity>,
    @InjectRepository(CreatorAgreementEntity)
    private agreementRepo: Repository<CreatorAgreementEntity>,
    private cacheService: ProjectSyncCacheService,
  ) {}

  // ========== User Preferences ==========

  async getUserPreference(
    memberId: number,
  ): Promise<CreatorUserPreferenceEntity | null> {
    // 尝试缓存
    const cached = await this.cacheService.getUserPreference(memberId);
    if (cached) {
      return cached;
    }

    const result = await this.preferenceRepo.findOne({
      where: { member_id: memberId },
    });

    if (result) {
      await this.cacheService.setUserPreference(memberId, result);
    }

    return result;
  }

  async saveUserPreference(
    memberId: number,
    dto: SaveUserPreferenceDto,
  ): Promise<CreatorUserPreferenceEntity> {
    const record = await this.preferenceRepo.findOne({
      where: { member_id: memberId },
    });

    let result: CreatorUserPreferenceEntity;

    if (record) {
      // 乐观锁更新
      const currentVersion = record.version;
      const updates: any = {
        version: currentVersion + 1,
        edit_count: record.edit_count + 1,
        updated_at: new Date(),
      };

      if (dto.theme !== undefined) updates.theme = dto.theme;
      if (dto.settings !== undefined) {
        updates.settings = { ...record.settings, ...dto.settings };
      }
      if (dto.agreement_type !== undefined)
        updates.agreement_type = dto.agreement_type;
      if (dto.agreement_version !== undefined)
        updates.agreement_version = dto.agreement_version;
      if (dto.agreement_accepted !== undefined)
        updates.agreement_accepted = dto.agreement_accepted;
      if (dto.agreement_signed_at !== undefined) {
        updates.agreement_signed_at = dto.agreement_signed_at
          ? new Date(dto.agreement_signed_at)
          : null;
      }

      const updateResult = await this.preferenceRepo.update(
        { id: record.id, version: currentVersion },
        updates,
      );

      if (updateResult.affected === 0) {
        throw new ConflictException('偏好设置已被其他会话修改，请刷新后重试');
      }

      result = { ...record, ...updates } as CreatorUserPreferenceEntity;
    } else {
      // 新建记录
      const newRecord = this.preferenceRepo.create({
        member_id: memberId,
        theme: dto.theme || 'dark',
        settings: dto.settings || {},
        version: 1,
        edit_count: 1,
        agreement_type: dto.agreement_type || null,
        agreement_version: dto.agreement_version || null,
        agreement_accepted: dto.agreement_accepted ?? false,
        agreement_signed_at: dto.agreement_signed_at
          ? new Date(dto.agreement_signed_at)
          : null,
      } as any);

      result = (await this.preferenceRepo.save(newRecord)) as any;
    }

    // 失效并更新缓存
    await this.cacheService.invalidateUserPreference(memberId);
    await this.cacheService.setUserPreference(memberId, result);

    return result;
  }

  // ========== Agreements ==========

  async getAgreement(
    type: string,
    version?: string,
  ): Promise<CreatorAgreementEntity | null> {
    if (version) {
      return this.agreementRepo.findOne({
        where: { agreement_type: type, agreement_version: version },
      });
    }
    // 获取该类型最新版本协议
    return this.agreementRepo.findOne({
      where: { agreement_type: type },
      order: { created_at: 'DESC' },
    });
  }

  async getAgreementById(id: string): Promise<CreatorAgreementEntity | null> {
    return this.agreementRepo.findOne({ where: { id } });
  }

  async createAgreement(
    dto: CreateAgreementDto,
  ): Promise<CreatorAgreementEntity> {
    // 检查同类型同版本是否已存在
    const existing = await this.agreementRepo.findOne({
      where: {
        agreement_type: dto.agreement_type,
        agreement_version: dto.agreement_version,
      },
    });
    if (existing) {
      throw new ConflictException(
        `协议已存在: ${dto.agreement_type} v${dto.agreement_version}`,
      );
    }
    const record = this.agreementRepo.create({
      agreement_type: dto.agreement_type,
      agreement_version: dto.agreement_version,
      content: dto.content,
    });
    return this.agreementRepo.save(record);
  }

  async updateAgreement(
    id: string,
    dto: UpdateAgreementDto,
  ): Promise<CreatorAgreementEntity> {
    const record = await this.agreementRepo.findOne({ where: { id } });
    if (!record) throw new NotFoundException('协议不存在');

    if (dto.content !== undefined) record.content = dto.content;
    record.updated_at = new Date();
    return this.agreementRepo.save(record);
  }

  async deleteAgreement(id: string): Promise<void> {
    const record = await this.agreementRepo.findOne({ where: { id } });
    if (!record) throw new NotFoundException('协议不存在');
    await this.agreementRepo.remove(record);
  }

  async listAgreements(type?: string): Promise<CreatorAgreementEntity[]> {
    const where: any = {};
    if (type) where.agreement_type = type;
    return this.agreementRepo.find({
      where,
      order: { agreement_type: 'ASC', created_at: 'DESC' },
    });
  }

  async getUserAgreementStatus(
    memberId: number,
    type: string,
  ): Promise<{ accepted: boolean; version?: string; signedAt?: Date }> {
    const preference = await this.preferenceRepo.findOne({
      where: { member_id: memberId },
    });
    if (!preference) return { accepted: false };
    if (preference.agreement_type !== type) return { accepted: false };
    return {
      accepted: preference.agreement_accepted,
      version: preference.agreement_version || undefined,
      signedAt: preference.agreement_signed_at || undefined,
    };
  }
}
