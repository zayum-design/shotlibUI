import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { ProjectSyncService } from './project-sync.service';
import { ProjectService } from './services/project.service';
import { EpisodeService } from './services/episode.service';
import { DramaEpisodeService } from './services/drama-episode.service';
import { InstantProjectService } from './services/instant-project.service';
import { InstantSyncHelperService } from './services/instant-sync-helper.service';
import { EpisodeSyncHelperService } from './services/episode-sync-helper.service';
import { MusicProjectService } from './services/music-project.service';
import { SnapshotService } from './services/snapshot.service';
import { UserPreferenceService } from './services/user-preference.service';
import { ProjectSyncCacheService } from './project-sync.cache.service';
import { CreatorProjectEntity } from './entities/creator-project.entity';
import { CreatorProjectDataEntity } from './entities/creator-project-data.entity';
import { CreatorEpisodeEntity } from './entities/creator-episode.entity';
import { CreatorEpisodeDataEntity } from './entities/creator-episode-data.entity';
import { CreatorProjectSnapshotEntity } from './entities/creator-project-snapshot.entity';
import { CreatorUserPreferenceEntity } from './entities/creator-user-preference.entity';
import { CreatorDramaEpisodeEntity } from './entities/creator-drama-episode.entity';
import { CreatorDramaEpisodeDataEntity } from './entities/creator-drama-episode-data.entity';
import { CreatorDramaAssetEntity } from './entities/creator-drama-asset.entity';
import { CreatorInstantProjectEntity } from './entities/creator-instant-project.entity';
import { CreatorInstantProjectDataEntity } from './entities/creator-instant-project-data.entity';
import { CreatorInstantSegmentEntity } from './entities/creator-instant-segment.entity';
import { CreatorInstantSegmentDataEntity } from './entities/creator-instant-segment-data.entity';
import { CreatorInstantSceneEntity } from './entities/creator-instant-scene.entity';
import { CreatorInstantSceneDataEntity } from './entities/creator-instant-scene-data.entity';
import { CreatorInstantAssetEntity } from './entities/creator-instant-asset.entity';
import { CreatorMusicProjectEntity } from './entities/creator-music-project.entity';
import { CreatorMusicProjectDataEntity } from './entities/creator-music-project-data.entity';
import { CreatorMusicProjectAssetEntity } from './entities/creator-music-project-asset.entity';
import { CreatorAgreementEntity } from './entities/creator-agreement.entity';

describe('ProjectSyncService', () => {
  let service: ProjectSyncService;
  let projectRepo: jest.Mocked<Repository<CreatorProjectEntity>>;
  let projectDataRepo: jest.Mocked<Repository<CreatorProjectDataEntity>>;
  let episodeRepo: jest.Mocked<Repository<CreatorEpisodeEntity>>;
  let episodeDataRepo: jest.Mocked<Repository<CreatorEpisodeDataEntity>>;
  let snapshotRepo: jest.Mocked<Repository<CreatorProjectSnapshotEntity>>;
  let preferenceRepo: jest.Mocked<Repository<CreatorUserPreferenceEntity>>;
  let dramaEpisodeRepo: jest.Mocked<Repository<CreatorDramaEpisodeEntity>>;
  let dramaEpisodeDataRepo: jest.Mocked<
    Repository<CreatorDramaEpisodeDataEntity>
  >;
  let assetRepo: jest.Mocked<Repository<CreatorDramaAssetEntity>>;
  let musicProjectRepo: jest.Mocked<Repository<CreatorMusicProjectEntity>>;
  let musicProjectDataRepo: jest.Mocked<
    Repository<CreatorMusicProjectDataEntity>
  >;
  let musicProjectAssetRepo: jest.Mocked<
    Repository<CreatorMusicProjectAssetEntity>
  >;
  let agreementRepo: jest.Mocked<Repository<CreatorAgreementEntity>>;
  let cacheService: jest.Mocked<ProjectSyncCacheService>;
  let instantProjectRepo: jest.Mocked<Repository<CreatorInstantProjectEntity>>;

  const mockRepo = () => ({
    find: jest.fn(),
    findOne: jest.fn(),
    findAndCount: jest.fn(),
    create: jest.fn((data) => data),
    save: jest.fn((data) => Promise.resolve({ id: 'test-id', ...data })),
    update: jest.fn(),
    delete: jest.fn(),
    manager: {
      transaction: jest.fn((cb) =>
        cb({
          findOne: jest.fn(),
          find: jest.fn().mockResolvedValue([]),
          save: jest.fn((data) => Promise.resolve({ id: 'test-id', ...data })),
          create: jest.fn((data) => data),
          update: jest.fn(),
          delete: jest.fn(),
          count: jest.fn(),
        }),
      ),
    },
    createQueryBuilder: jest.fn(() => ({
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      orderBy: jest.fn().mockReturnThis(),
      take: jest.fn().mockReturnThis(),
      getMany: jest.fn(),
    })),
  });

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        ProjectSyncService,
        ProjectService,
        EpisodeService,
        DramaEpisodeService,
        InstantProjectService,
        InstantSyncHelperService,
        EpisodeSyncHelperService,
        MusicProjectService,
        SnapshotService,
        UserPreferenceService,
        {
          provide: getRepositoryToken(CreatorProjectEntity),
          useValue: mockRepo(),
        },
        {
          provide: getRepositoryToken(CreatorProjectDataEntity),
          useValue: mockRepo(),
        },
        {
          provide: getRepositoryToken(CreatorEpisodeEntity),
          useValue: mockRepo(),
        },
        {
          provide: getRepositoryToken(CreatorEpisodeDataEntity),
          useValue: mockRepo(),
        },
        {
          provide: getRepositoryToken(CreatorProjectSnapshotEntity),
          useValue: mockRepo(),
        },
        {
          provide: getRepositoryToken(CreatorUserPreferenceEntity),
          useValue: mockRepo(),
        },
        {
          provide: getRepositoryToken(CreatorDramaEpisodeEntity),
          useValue: mockRepo(),
        },
        {
          provide: getRepositoryToken(CreatorDramaEpisodeDataEntity),
          useValue: mockRepo(),
        },
        {
          provide: getRepositoryToken(CreatorDramaAssetEntity),
          useValue: mockRepo(),
        },
        {
          provide: getRepositoryToken(CreatorMusicProjectEntity),
          useValue: mockRepo(),
        },
        {
          provide: getRepositoryToken(CreatorMusicProjectDataEntity),
          useValue: mockRepo(),
        },
        {
          provide: getRepositoryToken(CreatorMusicProjectAssetEntity),
          useValue: mockRepo(),
        },
        {
          provide: getRepositoryToken(CreatorAgreementEntity),
          useValue: mockRepo(),
        },
        {
          provide: getRepositoryToken(CreatorInstantProjectEntity),
          useValue: mockRepo(),
        },
        {
          provide: getRepositoryToken(CreatorInstantProjectDataEntity),
          useValue: mockRepo(),
        },
        {
          provide: getRepositoryToken(CreatorInstantSegmentEntity),
          useValue: mockRepo(),
        },
        {
          provide: getRepositoryToken(CreatorInstantSegmentDataEntity),
          useValue: mockRepo(),
        },
        {
          provide: getRepositoryToken(CreatorInstantSceneEntity),
          useValue: mockRepo(),
        },
        {
          provide: getRepositoryToken(CreatorInstantSceneDataEntity),
          useValue: mockRepo(),
        },
        {
          provide: getRepositoryToken(CreatorInstantAssetEntity),
          useValue: mockRepo(),
        },
        {
          provide: ProjectSyncCacheService,
          useValue: {
            getProjectList: jest.fn(),
            setProjectList: jest.fn(),
            invalidateProjectList: jest.fn(),
            getProjectData: jest.fn(),
            setProjectData: jest.fn(),
            invalidateProjectData: jest.fn(),
            getEpisodeData: jest.fn(),
            setEpisodeData: jest.fn(),
            invalidateEpisodeData: jest.fn(),
            getUserPreference: jest.fn(),
            setUserPreference: jest.fn(),
            invalidateUserPreference: jest.fn(),
            getSnapshotList: jest.fn(),
            setSnapshotList: jest.fn(),
            invalidateSnapshotList: jest.fn(),
            delPattern: jest.fn(),
          },
        },
      ],
    }).compile();

    service = module.get<ProjectSyncService>(ProjectSyncService);
    projectRepo = module.get(getRepositoryToken(CreatorProjectEntity));
    projectDataRepo = module.get(getRepositoryToken(CreatorProjectDataEntity));
    episodeRepo = module.get(getRepositoryToken(CreatorEpisodeEntity));
    episodeDataRepo = module.get(getRepositoryToken(CreatorEpisodeDataEntity));
    snapshotRepo = module.get(getRepositoryToken(CreatorProjectSnapshotEntity));
    preferenceRepo = module.get(
      getRepositoryToken(CreatorUserPreferenceEntity),
    );
    dramaEpisodeRepo = module.get(
      getRepositoryToken(CreatorDramaEpisodeEntity),
    );
    dramaEpisodeDataRepo = module.get(
      getRepositoryToken(CreatorDramaEpisodeDataEntity),
    );
    assetRepo = module.get(getRepositoryToken(CreatorDramaAssetEntity));
    musicProjectRepo = module.get(
      getRepositoryToken(CreatorMusicProjectEntity),
    );
    musicProjectDataRepo = module.get(
      getRepositoryToken(CreatorMusicProjectDataEntity),
    );
    musicProjectAssetRepo = module.get(
      getRepositoryToken(CreatorMusicProjectAssetEntity),
    );
    agreementRepo = module.get(getRepositoryToken(CreatorAgreementEntity));
    cacheService = module.get(ProjectSyncCacheService);
    instantProjectRepo = module.get(
      getRepositoryToken(CreatorInstantProjectEntity),
    );
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  describe('getProjects', () => {
    it('应该从缓存返回项目列表', async () => {
      const cached = { list: [{ id: '1', name: 'Test' }], total: 1 };
      cacheService.getProjectList.mockResolvedValue(cached);

      const result = await service.getProjects(1, { page: 1, pageSize: 20 });

      expect(result).toEqual(cached);
      expect(projectRepo.findAndCount).not.toHaveBeenCalled();
    });

    it('缓存未命中时应该从数据库查询并写入缓存', async () => {
      cacheService.getProjectList.mockResolvedValue(null);
      const dbResult = [[{ id: '1', name: 'Test' }], 1];
      projectRepo.findAndCount.mockResolvedValue(dbResult as any);
      instantProjectRepo.findAndCount.mockResolvedValue([[], 0] as any);

      const result = await service.getProjects(1, { page: 1, pageSize: 20 });

      expect(result.list).toHaveLength(1);
      expect(result.total).toBe(1);
      expect(cacheService.setProjectList).toHaveBeenCalled();
    });
  });

  describe('saveProjectData - 乐观锁', () => {
    it('更新成功时应增加版本号', async () => {
      const record = {
        id: 'pd-1',
        project_id: 'p-1',
        member_id: 1,
        category: 'drama',
        data: {},
        version: 3,
        edit_count: 5,
      };
      projectRepo.findOne.mockResolvedValue({ id: 'p-1', member_id: 1 } as any);
      projectDataRepo.findOne.mockResolvedValue(record as any);
      projectDataRepo.update.mockResolvedValue({ affected: 1 } as any);

      const result = await service.saveProjectData(1, 'p-1', {
        category: 'drama',
        data: { script: 'test' },
      });

      expect(projectDataRepo.update).toHaveBeenCalledWith(
        { id: 'pd-1', version: 3 },
        expect.objectContaining({ version: 4, edit_count: 6 }),
      );
      expect(result.version).toBe(4);
    });

    it('乐观锁冲突时应抛出 ConflictException', async () => {
      const record = {
        id: 'pd-1',
        project_id: 'p-1',
        member_id: 1,
        category: 'drama',
        data: {},
        version: 3,
        edit_count: 5,
      };
      projectRepo.findOne.mockResolvedValue({ id: 'p-1', member_id: 1 } as any);
      projectDataRepo.findOne.mockResolvedValue(record as any);
      projectDataRepo.update.mockResolvedValue({ affected: 0 } as any);

      await expect(
        service.saveProjectData(1, 'p-1', {
          category: 'drama',
          data: { script: 'test' },
        }),
      ).rejects.toThrow('数据已被其他会话修改');
    });
  });

  describe('saveProjectData - 兼容层分集拆分', () => {
    it('drama 数据应自动拆分 episodes', async () => {
      projectRepo.findOne.mockResolvedValue({ id: 'p-1', member_id: 1 } as any);
      projectDataRepo.findOne.mockResolvedValue(null);
      projectDataRepo.create.mockImplementation((d: any) => d);
      projectDataRepo.save.mockImplementation((d: any) =>
        Promise.resolve({ id: 'pd-1', ...d }),
      );

      const dataWithEpisodes = {
        characters: [{ id: 'c1', name: '主角' }],
        episodes: [
          { id: 'e1', title: '第一集', index: 1 },
          { id: 'e2', title: '第二集', index: 2 },
        ],
      };

      const result = await service.saveProjectData(1, 'p-1', {
        category: 'drama',
        data: dataWithEpisodes,
      });

      // 全局数据应不含 episodes
      expect(result.data).not.toHaveProperty('episodes');
      expect(result.data).toHaveProperty('characters');
    });
  });

  describe('getProjectData - 兼容层分集合并', () => {
    it('drama 分类不再合并 episodes 到 data，应单独返回 episodes 数组', async () => {
      projectRepo.findOne.mockResolvedValue({ id: 'p-1', member_id: 1 } as any);
      projectDataRepo.findOne.mockResolvedValue({
        id: 'pd-1',
        project_id: 'p-1',
        member_id: 1,
        category: 'drama',
        data: { characters: [] },
        version: 1,
      } as any);
      episodeRepo.find.mockResolvedValue([
        { id: 'ep-1', project_id: 'p-1', episode_number: 1 },
      ] as any);
      episodeDataRepo.findOne.mockResolvedValue({
        episode_id: 'ep-1',
        data: { title: '第一集' },
      } as any);

      const result = await service.getProjectData(1, 'p-1', 'drama');

      // drama 已迁移到多集模式，episodes 不再合并回 data
      expect(result.projectData!.data).not.toHaveProperty('episodes');
      expect(result.episodes).toHaveLength(1);
    });
  });

  describe('saveEpisodeData - 乐观锁', () => {
    it('更新成功时应增加版本号并更新缓存', async () => {
      projectRepo.findOne.mockResolvedValue({ id: 'p-1', member_id: 1 } as any);
      episodeRepo.findOne.mockResolvedValue({
        id: 'ep-1',
        project_id: 'p-1',
        member_id: 1,
      } as any);
      const record = {
        id: 'ed-1',
        episode_id: 'ep-1',
        data: {},
        version: 2,
        edit_count: 3,
      };
      episodeDataRepo.findOne.mockResolvedValue(record as any);
      episodeDataRepo.update.mockResolvedValue({ affected: 1 } as any);

      const result = await service.saveEpisodeData(1, 'ep-1', {
        data: { shots: [] },
      });

      expect(episodeDataRepo.update).toHaveBeenCalledWith(
        { id: 'ed-1', version: 2 },
        expect.objectContaining({ version: 3, edit_count: 4 }),
      );
      expect(cacheService.invalidateEpisodeData).toHaveBeenCalledWith('ep-1');
      expect(result.version).toBe(3);
    });
  });

  describe('saveUserPreference - 乐观锁', () => {
    it('更新成功时应增加版本号', async () => {
      const record = {
        id: 'up-1',
        member_id: 1,
        theme: 'dark',
        settings: {},
        version: 2,
        edit_count: 1,
      };
      preferenceRepo.findOne.mockResolvedValue(record as any);
      preferenceRepo.update.mockResolvedValue({ affected: 1 } as any);

      const result = await service.saveUserPreference(1, { theme: 'light' });

      expect(preferenceRepo.update).toHaveBeenCalledWith(
        { id: 'up-1', version: 2 },
        expect.objectContaining({ version: 3, theme: 'light' }),
      );
      expect(cacheService.invalidateUserPreference).toHaveBeenCalledWith(1);
      expect(result.version).toBe(3);
    });

    it('乐观锁冲突时应抛出 ConflictException', async () => {
      const record = {
        id: 'up-1',
        member_id: 1,
        theme: 'dark',
        settings: {},
        version: 2,
        edit_count: 1,
      };
      preferenceRepo.findOne.mockResolvedValue(record as any);
      preferenceRepo.update.mockResolvedValue({ affected: 0 } as any);

      await expect(
        service.saveUserPreference(1, { theme: 'light' }),
      ).rejects.toThrow('偏好设置已被其他会话修改');
    });
  });

  describe('deleteProject - 软删除', () => {
    it('应将项目状态设为 deleted 并失效缓存', async () => {
      const project = { id: 'p-1', member_id: 1, status: 'active' };
      projectRepo.findOne.mockResolvedValue(project as any);
      projectRepo.save.mockImplementation((d) => Promise.resolve(d as any));

      await service.deleteProject(1, 'p-1');

      expect(projectRepo.save).toHaveBeenCalledWith(
        expect.objectContaining({ status: 'deleted' }),
      );
      expect(cacheService.invalidateProjectList).toHaveBeenCalledWith(1);
      expect(cacheService.invalidateProjectData).toHaveBeenCalledWith('p-1');
    });
  });

  describe('缓存集成', () => {
    it('getUserPreference 应优先从缓存读取', async () => {
      const cached = { id: 'up-1', member_id: 1, theme: 'dark', settings: {} };
      cacheService.getUserPreference.mockResolvedValue(cached);

      const result = await service.getUserPreference(1);

      expect(result).toEqual(cached);
      expect(preferenceRepo.findOne).not.toHaveBeenCalled();
    });

    it('getUserPreference 缓存未命中时应查库并写入缓存', async () => {
      cacheService.getUserPreference.mockResolvedValue(null);
      const dbRecord = {
        id: 'up-1',
        member_id: 1,
        theme: 'dark',
        settings: {},
      };
      preferenceRepo.findOne.mockResolvedValue(dbRecord as any);

      const result = await service.getUserPreference(1);

      expect(result).toEqual(dbRecord);
      expect(cacheService.setUserPreference).toHaveBeenCalledWith(1, dbRecord);
    });
  });
});
