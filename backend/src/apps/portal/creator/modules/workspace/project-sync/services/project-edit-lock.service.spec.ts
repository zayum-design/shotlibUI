import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { ProjectEditLockService } from './project-edit-lock.service';
import { CreatorProjectEditLockEntity } from '../entities/creator-project-edit-lock.entity';

describe('ProjectEditLockService', () => {
  let service: ProjectEditLockService;
  let repo: jest.Mocked<Repository<CreatorProjectEditLockEntity>>;

  const future = () => new Date(Date.now() + 3600_000);
  const past = () => new Date(Date.now() - 1000);

  beforeEach(async () => {
    repo = {
      findOne: jest.fn(),
      create: jest.fn((d) => d as any),
      upsert: jest.fn(),
      update: jest.fn(),
      delete: jest.fn(),
    } as any;
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        ProjectEditLockService,
        { provide: getRepositoryToken(CreatorProjectEditLockEntity), useValue: repo },
      ],
    }).compile();
    service = module.get(ProjectEditLockService);
  });

  it('无锁时任意写入放行', async () => {
    repo.findOne.mockResolvedValue(null);
    await expect(service.assertWritable('p1', 2, false)).resolves.toBeUndefined();
  });

  it('他人持锁：网页票据 423', async () => {
    repo.findOne.mockResolvedValue({ project_id: 'p1', member_id: 1, expires_at: future() } as any);
    await expect(service.assertWritable('p1', 2, false)).rejects.toMatchObject({ status: 423 });
  });

  it('他人持锁：agent 票据同样 423（不能越权替别人写）', async () => {
    repo.findOne.mockResolvedValue({ project_id: 'p1', member_id: 1, expires_at: future() } as any);
    await expect(service.assertWritable('p1', 2, true)).rejects.toMatchObject({ status: 423 });
  });

  it('持锁会员本人的 agent 票据放行并续期', async () => {
    repo.findOne.mockResolvedValue({ project_id: 'p1', member_id: 1, expires_at: future() } as any);
    await expect(service.assertWritable('p1', 1, true)).resolves.toBeUndefined();
    expect(repo.update).toHaveBeenCalled();
  });

  it('持锁会员本人的网页票据仍被拒绝（两端只读的核心用例）', async () => {
    repo.findOne.mockResolvedValue({ project_id: 'p1', member_id: 1, expires_at: future() } as any);
    await expect(service.assertWritable('p1', 1, false)).rejects.toMatchObject({ status: 423 });
  });

  it('过期锁自动清理并放行', async () => {
    repo.findOne.mockResolvedValue({ project_id: 'p1', member_id: 1, expires_at: past() } as any);
    await expect(service.assertWritable('p1', 1, false)).resolves.toBeUndefined();
    expect(repo.delete).toHaveBeenCalledWith({ project_id: 'p1' });
  });

  it('acquire 撞他人有效锁抛 423', async () => {
    repo.findOne.mockResolvedValue({ project_id: 'p1', member_id: 1, expires_at: future() } as any);
    await expect(service.acquire('p1', 2)).rejects.toMatchObject({ status: 423 });
  });

  it('acquire 无锁时写入锁行并返回到期时间', async () => {
    repo.findOne.mockResolvedValue(null);
    const res = await service.acquire('p1', 1);
    expect(res.locked).toBe(true);
    expect(res.expiresAt).toBeGreaterThan(Date.now());
    expect(repo.upsert).toHaveBeenCalled();
  });
});
