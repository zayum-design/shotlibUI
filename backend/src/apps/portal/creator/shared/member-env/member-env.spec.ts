/**
 * 会员个人配置(SaaS 模式)核心单测
 *
 * 覆盖:context(严格自备/回退/并发隔离)、store(白名单/校验)、
 * 装饰器(包装/元数据保留/两种 memberId 位置)、拦截器(HTTP 上下文注入)
 */
import 'reflect-metadata';

import { MemberEnvInterceptor } from './member-env.interceptor';
import { MemberEnvStoreService } from './member-env-store.service';
import {
  ProcessorsInMemberEnv,
  isMemberEnvWrapped,
} from './processors-in-member-env.decorator';
import {
  currentMemberId,
  getMemberEnvValue,
  isSaasMode,
  runWithMemberEnv,
  setMemberEnvLoader,
} from './member-env.context';

const BULL_QUEUE_PROCESS_METADATA = 'bull:module_queue_process';

describe('member-env context', () => {
  const ORIGINAL_ENV = { ...process.env };

  afterEach(() => {
    process.env = { ...ORIGINAL_ENV };
    setMemberEnvLoader(null as unknown as (id: number) => Promise<Record<string, string>>);
  });

  it('无会员上下文:读取 process.env(现状口径)', () => {
    process.env.DEEPSEEK_API_KEY = 'env-key';
    expect(getMemberEnvValue('DEEPSEEK_API_KEY')).toBe('env-key');
    expect(currentMemberId()).toBeNull();
  });

  it('有会员上下文 + 白名单键:严格自备,不回退 env', () => {
    process.env.MINIMAX_API_KEY = 'env-key';
    runWithMemberEnv({ memberId: 7, values: { MINIMAX_API_KEY: 'user-key' } }, () => {
      expect(getMemberEnvValue('MINIMAX_API_KEY')).toBe('user-key');
      expect(currentMemberId()).toBe(7);
    });
    // 上下文外回到 env 口径
    expect(getMemberEnvValue('MINIMAX_API_KEY')).toBe('env-key');
  });

  it('有会员上下文 + 未填键:空串(严格自备,不回退 env)', () => {
    process.env.SUNO_API_KEY = 'env-key';
    runWithMemberEnv({ memberId: 7, values: {} }, () => {
      expect(getMemberEnvValue('SUNO_API_KEY')).toBe('');
    });
  });

  it('有会员上下文 + 非白名单键:回退 env(系统键不可被会员覆盖)', () => {
    process.env.REDIS_HOST = 'redis-env';
    runWithMemberEnv({ memberId: 7, values: { REDIS_HOST: 'evil' } }, () => {
      expect(getMemberEnvValue('REDIS_HOST')).toBe('redis-env');
    });
  });

  it('并发隔离:交错 async 各读各的覆盖表', async () => {
    const markerA = runWithMemberEnv(
      { memberId: 1, values: { DEEPSEEK_API_KEY: 'a-key' } },
      async () => {
        await new Promise((r) => setTimeout(r, 10));
        await new Promise((r) => setTimeout(r, 10));
        return getMemberEnvValue('DEEPSEEK_API_KEY');
      },
    );
    const markerB = runWithMemberEnv(
      { memberId: 2, values: { DEEPSEEK_API_KEY: 'b-key' } },
      async () => {
        await new Promise((r) => setTimeout(r, 5));
        return getMemberEnvValue('DEEPSEEK_API_KEY');
      },
    );
    await expect(markerA).resolves.toBe('a-key');
    await expect(markerB).resolves.toBe('b-key');
  });

  it('ALS 经 globalThis 符号共享(动态加载副本不分叉)', () => {
    const symbol = Symbol.for('shotlib.memberEnvAls');
    expect((globalThis as Record<symbol, unknown>)[symbol]).toBeDefined();
  });

  it('isSaasMode 按 env 开关', () => {
    process.env.SAAS_MODE = 'true';
    expect(isSaasMode()).toBe(true);
    process.env.SAAS_MODE = 'false';
    expect(isSaasMode()).toBe(false);
    delete process.env.SAAS_MODE;
    expect(isSaasMode()).toBe(false);
  });
});

describe('member-env store(校验与清洗)', () => {
  const buildStore = () => {
    const rows = new Map<number, { member_id: number; values: Record<string, string> }>();
    const repo = {
      findOne: jest.fn(async ({ where }: { where: { member_id: number } }) =>
        rows.get(where.member_id),
      ),
      create: jest.fn((input: { member_id: number; values: Record<string, string> }) => input),
      save: jest.fn(async (input: { member_id: number; values: Record<string, string> }) => {
        rows.set(input.member_id, { member_id: input.member_id, values: input.values });
        return input;
      }),
    } as unknown as RepositoryLike;
    const store = new MemberEnvStoreService(repo as never);
    return { store, rows };
  };
  type RepositoryLike = {
    findOne: (opts: unknown) => Promise<unknown>;
    create: (input: unknown) => unknown;
    save: (input: unknown) => Promise<unknown>;
  };

  beforeEach(() => {
    process.env.SAAS_MODE = 'true';
  });
  afterEach(() => {
    delete process.env.SAAS_MODE;
    delete process.env.SAAS_ALLOW_PRIVATE_URLS;
  });

  it('保存:白名单外键丢弃、trim、空串删除', async () => {
    const { store } = buildStore();
    const saved = await store.saveValues(5, {
      DEEPSEEK_API_KEY: '  user-key  ',
      NOT_IN_LIST: 'dropped',
      SUNO_API_KEY: '   ',
    });
    expect(saved).toEqual({ DEEPSEEK_API_KEY: 'user-key' });
    const values = await store.getValues(5);
    expect(values).toEqual({ DEEPSEEK_API_KEY: 'user-key' });
  });

  it('保存:非白名单键不落库,读取只返回白名单内字符串', async () => {
    const { store, rows } = buildStore();
    rows.set(9, {
      member_id: 9,
      values: { DEEPSEEK_API_KEY: 'k', REDIS_HOST: 'evil', junk: 1 } as never,
    });
    const values = await store.getValues(9);
    expect(values).toEqual({ DEEPSEEK_API_KEY: 'k' });
  });

  it('保存:枚举键非法取值拒绝', async () => {
    const { store } = buildStore();
    await expect(
      store.saveValues(5, { MINIMAXH3_IR_BACKEND: 'not-a-backend' }),
    ).rejects.toThrow(/取值须为/);
  });

  it('保存:URL 键非 http(s) 拒绝', async () => {
    const { store } = buildStore();
    await expect(
      store.saveValues(5, { COMFYUI_BASE_URL: 'ftp://1.2.3.4' }),
    ).rejects.toThrow(/http/);
  });

  it('保存:超长值拒绝', async () => {
    const { store } = buildStore();
    await expect(
      store.saveValues(5, { DEEPSEEK_API_KEY: 'k'.repeat(600) }),
    ).rejects.toThrow(/超过 512/);
  });

  it('保存:非字符串值拒绝', async () => {
    const { store } = buildStore();
    await expect(
      store.saveValues(5, { DEEPSEEK_API_KEY: 123 as never }),
    ).rejects.toThrow(/字符串/);
  });

  it('收紧模式:URL 指向内网 IP 字面量拒绝,公网 IP 放行', async () => {
    process.env.SAAS_ALLOW_PRIVATE_URLS = 'false';
    const { store } = buildStore();
    await expect(
      store.saveValues(5, { COMFYUI_BASE_URL: 'http://127.0.0.1:8188' }),
    ).rejects.toThrow(/内网/);
    await expect(
      store.saveValues(5, { COMFYUI_BASE_URL: 'http://192.168.1.10:8188' }),
    ).rejects.toThrow(/内网/);
    // 公网 IP 字面量(不触发 DNS 解析路径)
    await expect(
      store.saveValues(5, { COMFYUI_BASE_URL: 'http://93.184.216.34:8188' }),
    ).resolves.toEqual({ COMFYUI_BASE_URL: 'http://93.184.216.34:8188' });
  });

  it('默认(允许内网):内网地址放行', async () => {
    delete process.env.SAAS_ALLOW_PRIVATE_URLS;
    const { store } = buildStore();
    await expect(
      store.saveValues(5, { COMFYUI_BASE_URL: 'http://127.0.0.1:8188' }),
    ).resolves.toEqual({ COMFYUI_BASE_URL: 'http://127.0.0.1:8188' });
  });

  it('保存即刷新缓存:同进程立即读到新值', async () => {
    const { store } = buildStore();
    await store.saveValues(5, { DEEPSEEK_API_KEY: 'v1' });
    expect(await store.getValues(5)).toEqual({ DEEPSEEK_API_KEY: 'v1' });
    await store.saveValues(5, { DEEPSEEK_API_KEY: 'v2' });
    expect(await store.getValues(5)).toEqual({ DEEPSEEK_API_KEY: 'v2' });
  });
});

describe('ProcessorsInMemberEnv 装饰器', () => {
  const ORIGINAL_ENV = { ...process.env };
  const loadCalls: number[] = [];

  const makeTestClass = () => {
    class FakeProcessor {
      async handlerInData(job: { data?: { memberId?: number } }) {
        return { scope: getMemberEnvValue('DEEPSEEK_API_KEY'), uid: currentMemberId() };
      }
      async handlerInRequest(job: { data?: { request?: { memberId?: number } } }) {
        return { scope: getMemberEnvValue('DEEPSEEK_API_KEY'), uid: currentMemberId() };
      }
      async plainHandler(job: unknown) {
        return 'plain';
      }
    }
    // 手动模拟 @Process 装饰器产生的元数据(就在函数对象上)
    const proto = FakeProcessor.prototype as unknown as Record<string, unknown>;
    for (const name of ['handlerInData', 'handlerInRequest']) {
      const descriptor = Object.getOwnPropertyDescriptor(proto, name)!;
      Reflect.defineMetadata(
        BULL_QUEUE_PROCESS_METADATA,
        { name },
        descriptor.value as object,
      );
    }
    return FakeProcessor;
  };

  beforeEach(() => {
    process.env.SAAS_MODE = 'true';
    process.env.DEEPSEEK_API_KEY = 'env-key';
    loadCalls.length = 0;
    setMemberEnvLoader(async (id: number) => {
      loadCalls.push(id);
      return id === 1
        ? { DEEPSEEK_API_KEY: 'user1-key' }
        : { DEEPSEEK_API_KEY: 'user2-key' };
    });
  });
  afterEach(() => {
    process.env = { ...ORIGINAL_ENV };
    setMemberEnvLoader(null as unknown as (id: number) => Promise<Record<string, string>>);
  });

  it('包装带 bull 元数据的方法、保留元数据、不打无元数据方法', () => {
    const FakeProcessor = makeTestClass();
    ProcessorsInMemberEnv()(FakeProcessor);
    const proto = FakeProcessor.prototype as unknown as Record<string, unknown>;
    expect(isMemberEnvWrapped(proto.handlerInData)).toBe(true);
    expect(isMemberEnvWrapped(proto.handlerInRequest)).toBe(true);
    expect(isMemberEnvWrapped(proto.plainHandler)).toBe(false);
    // 元数据保留(bull explorer 依赖它注册队列)
    expect(
      Reflect.getMetadata(BULL_QUEUE_PROCESS_METADATA, proto.handlerInData as object),
    ).toEqual({ name: 'handlerInData' });
    expect(
      Reflect.getMetadata(BULL_QUEUE_PROCESS_METADATA, proto.handlerInRequest as object),
    ).toEqual({ name: 'handlerInRequest' });
  });

  it('job.data.memberId:handler 内读到该会员覆盖表(严格自备)', async () => {
    const FakeProcessor = makeTestClass();
    ProcessorsInMemberEnv()(FakeProcessor);
    const instance = new FakeProcessor();
    const result = await instance.handlerInData({ data: { memberId: 1 } });
    expect(result).toEqual({ scope: 'user1-key', uid: 1 });
    expect(loadCalls).toEqual([1]);
  });

  it('job.data.request.memberId(generate-image 形态)同样生效', async () => {
    const FakeProcessor = makeTestClass();
    ProcessorsInMemberEnv()(FakeProcessor);
    const instance = new FakeProcessor();
    const result = await instance.handlerInRequest({
      data: { request: { memberId: 2 } },
    });
    expect(result).toEqual({ scope: 'user2-key', uid: 2 });
  });

  it('无 memberId 的 job 直通(env 口径,不触发 loader)', async () => {
    const FakeProcessor = makeTestClass();
    ProcessorsInMemberEnv()(FakeProcessor);
    const instance = new FakeProcessor();
    const result = await instance.handlerInData({ data: {} });
    expect(result).toEqual({ scope: 'env-key', uid: null });
    expect(loadCalls).toEqual([]);
  });

  it('非 SaaS 模式直通(env 口径)', async () => {
    delete process.env.SAAS_MODE;
    const FakeProcessor = makeTestClass();
    ProcessorsInMemberEnv()(FakeProcessor);
    const instance = new FakeProcessor();
    const result = await instance.handlerInData({ data: { memberId: 1 } });
    expect(result).toEqual({ scope: 'env-key', uid: null });
    expect(loadCalls).toEqual([]);
  });
});

describe('MemberEnvInterceptor(HTTP 上下文注入)', () => {
  const ORIGINAL_ENV = { ...process.env };

  beforeEach(() => {
    process.env.SAAS_MODE = 'true';
    process.env.MINIMAX_API_KEY = 'env-key';
  });
  afterEach(() => {
    process.env = { ...ORIGINAL_ENV };
  });

  const buildDeps = () => {
    const storeValues: Record<string, string> = { MINIMAX_API_KEY: 'user-key' };
    const store = { getValues: jest.fn(async () => storeValues) };
    const interceptor = new MemberEnvInterceptor(store as never);
    return { interceptor, store };
  };

  const makeContext = (user?: { id: number }) => ({
    switchToHttp: () => ({
      getRequest: () => ({ user }),
    }),
  });

  const runInterceptor = (
    interceptor: MemberEnvInterceptor,
    context: unknown,
    handlerInScope: () => { seen: string; uid: number | null },
  ): Promise<{ seen: string; uid: number | null }> =>
    new Promise((resolve, reject) => {
      const next = {
        handle: () =>
          new (require('rxjs').Observable)((subscriber: { next: (v: unknown) => void }) => {
            // handler 执行发生在 Observable 被订阅时(Nest 真实时序)
            try {
              subscriber.next(handlerInScope());
              subscriber.complete();
            } catch (e) {
              subscriber.error(e);
            }
          }),
      };
      interceptor.intercept(context as never, next as never).subscribe({
        next: (v: unknown) => resolve(v as { seen: string; uid: number | null }),
        error: reject,
      });
    });

  it('登录会员请求:handler 执行期间上下文生效(严格自备)', async () => {
    const { interceptor, store } = buildDeps();
    const result = await runInterceptor(
      interceptor,
      makeContext({ id: 42 }),
      () => ({ seen: getMemberEnvValue('MINIMAX_API_KEY'), uid: currentMemberId() }),
    );
    expect(result).toEqual({ seen: 'user-key', uid: 42 });
    expect(store.getValues).toHaveBeenCalledWith(42);
  });

  it('未登录(@Public)请求:直通 env 口径', async () => {
    const { interceptor, store } = buildDeps();
    const result = await runInterceptor(
      interceptor,
      makeContext(undefined),
      () => ({ seen: getMemberEnvValue('MINIMAX_API_KEY'), uid: currentMemberId() }),
    );
    expect(result).toEqual({ seen: 'env-key', uid: null });
    expect(store.getValues).not.toHaveBeenCalled();
  });

  it('非 SaaS 模式:直通 env 口径,不查库', async () => {
    delete process.env.SAAS_MODE;
    const { interceptor, store } = buildDeps();
    const result = await runInterceptor(
      interceptor,
      makeContext({ id: 42 }),
      () => ({ seen: getMemberEnvValue('MINIMAX_API_KEY'), uid: currentMemberId() }),
    );
    expect(result).toEqual({ seen: 'env-key', uid: null });
    expect(store.getValues).not.toHaveBeenCalled();
  });
});
