import { Test, TestingModule } from '@nestjs/testing';
import { ExecutionContext } from '@nestjs/common';
import { getRepositoryToken } from '@nestjs/typeorm';
import { ProjectEditLockGuard } from './project-edit-lock.guard';
import { ProjectEditLockService } from '../services/project-edit-lock.service';
import { CreatorDramaEpisodeEntity } from '../entities/creator-drama-episode.entity';
import { CreatorEpisodeEntity } from '../entities/creator-episode.entity';
import { CreatorProjectSnapshotEntity } from '../entities/creator-project-snapshot.entity';

describe('ProjectEditLockGuard', () => {
  let guard: ProjectEditLockGuard;
  let locks: { assertWritable: jest.Mock };
  let dramaRepo: { findOne: jest.Mock };
  let episodeRepo: { findOne: jest.Mock };
  let snapshotRepo: { findOne: jest.Mock };

  const ctxOf = (req: any): ExecutionContext =>
    ({ switchToHttp: () => ({ getRequest: () => req }) }) as any;

  beforeEach(async () => {
    locks = { assertWritable: jest.fn(async () => undefined) };
    dramaRepo = { findOne: jest.fn(async () => ({ project_id: 'p-drama' })) };
    episodeRepo = { findOne: jest.fn(async () => ({ project_id: 'p-episode' })) };
    snapshotRepo = { findOne: jest.fn(async () => ({ project_id: 'p-snapshot' })) };
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        ProjectEditLockGuard,
        { provide: ProjectEditLockService, useValue: locks },
        { provide: getRepositoryToken(CreatorDramaEpisodeEntity), useValue: dramaRepo },
        { provide: getRepositoryToken(CreatorEpisodeEntity), useValue: episodeRepo },
        { provide: getRepositoryToken(CreatorProjectSnapshotEntity), useValue: snapshotRepo },
      ],
    }).compile();
    guard = module.get(ProjectEditLockGuard);
  });

  const req = (method: string, route: string, id?: string, body?: any, user?: any) => ({
    method,
    route: { path: route },
    params: id ? { id } : {},
    body,
    url: route,
    user,
  });

  it('GET 请求直接放行', async () => {
    await guard.canActivate(ctxOf(req('GET', '/api/creator/projects/:id/data', 'p1', undefined, { id: 1 })));
    expect(locks.assertWritable).not.toHaveBeenCalled();
  });

  it('项目维度写请求取 params.id 作为 projectId', async () => {
    await guard.canActivate(ctxOf(req('PUT', '/api/creator/projects/:id/data', 'p1', {}, { id: 1, via: 'agent' })));
    expect(locks.assertWritable).toHaveBeenCalledWith('p1', 1, true);
  });

  it('分集数据写请求反查 project_id', async () => {
    await guard.canActivate(ctxOf(req('PUT', '/api/creator/drama/episodes/:id/data', 'e1', {}, { id: 1 })));
    expect(dramaRepo.findOne).toHaveBeenCalledWith({ where: { id: 'e1' } });
    expect(locks.assertWritable).toHaveBeenCalledWith('p-drama', 1, false);
  });

  it('旧版分集写请求反查 project_id', async () => {
    await guard.canActivate(ctxOf(req('PUT', '/api/creator/episodes/:id/data', 'e2', {}, { id: 1 })));
    expect(episodeRepo.findOne).toHaveBeenCalledWith({ where: { id: 'e2' } });
    expect(locks.assertWritable).toHaveBeenCalledWith('p-episode', 1, false);
  });

  it('快照恢复反查 project_id', async () => {
    await guard.canActivate(ctxOf(req('POST', '/api/creator/snapshots/:id/restore', 's1', {}, { id: 1 })));
    expect(snapshotRepo.findOne).toHaveBeenCalledWith({ where: { id: 's1' } });
    expect(locks.assertWritable).toHaveBeenCalledWith('p-snapshot', 1, false);
  });

  it('body.project_id 兜底（reorder 类）', async () => {
    await guard.canActivate(ctxOf(req('POST', '/api/creator/drama/episodes/reorder', undefined, { project_id: 'p-body' }, { id: 1 })));
    expect(locks.assertWritable).toHaveBeenCalledWith('p-body', 1, false);
  });

  it('无登录态直通（鉴权守卫另行处理）', async () => {
    await guard.canActivate(ctxOf(req('PUT', '/api/creator/projects/:id/data', 'p1', {}, undefined)));
    expect(locks.assertWritable).not.toHaveBeenCalled();
  });
});
