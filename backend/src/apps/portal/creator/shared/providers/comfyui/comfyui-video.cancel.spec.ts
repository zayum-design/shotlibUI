/**
 * ComfyUI 取消任务(cancel)契约回归测试(2026-11-23)
 *
 * 背景:服务器侧 API 说明(comfyui-test/20261123-ComfyUI-API-使用说明.md)写明
 *   - `POST /interrupt` 支持带 `{"prompt_id": "..."}` **只中断指定任务**;
 *     不带就是**全局中断**,会把队列里其它正在跑的任务一起打断
 *     (服务器放行多个来源网段,存在并发客户端)。
 *   - 删除历史记录的正确端点是 `POST /history` + `{"delete":[id]}`。
 *
 * 本平台原实现与之有两处偏差(2026-11-23 在 ComfyUI 0.45.2 上实测确认):
 *   ① `DELETE /history/{taskId}` —— **该端点不存在**,实测 HTTP 405
 *      Method Not Allowed → 删除这一步从未真正生效,历史记录一直残留;
 *   ② `/interrupt` 不带 body —— 变成全局中断,存在误伤其它任务的风险。
 *
 * 本 spec 锁三件事:
 * ① 精准中断:请求体必须带 prompt_id;
 * ② 精准中断**成功**时不得再发全局中断(避免误伤);
 * ③ 删历史必须是 `POST /history` + `{"delete":[...]}`,
 *    **不得**再出现 `DELETE /history/{id}`(该端点 405);
 * 另:任何一步失败都不得抛出(取消是尽力而为)。
 */
import { ComfyUIVideoAdapter } from './comfyui-video.adapter';

interface Call {
  url: string;
  method: string;
  body?: any;
}

describe('ComfyUI cancel 契约', () => {
  let adapter: ComfyUIVideoAdapter;
  let calls: Call[];

  const mockFetcher = (
    handler: (url: string, method: string, body: any) => number,
  ) => {
    calls = [];
    const fetcher = async (url: string, options?: any) => {
      const method = options?.method || 'GET';
      let body: any = undefined;
      if (typeof options?.body === 'string') {
        try {
          body = JSON.parse(options.body);
        } catch {
          body = options.body;
        }
      }
      calls.push({ url, method, body });
      const status = handler(url, method, body);
      return {
        ok: status >= 200 && status < 300,
        status,
        clone: () => ({ ok: true, status: 200, text: async () => '' }),
        text: async () => '',
        json: async () => ({}),
      } as unknown as Response;
    };
    jest
      .spyOn(adapter as any, 'fetcher')
      .mockReturnValue(fetcher as any);
  };

  beforeAll(async () => {
    // getComfyBaseUrl() 直接读 env(每次调用都读),jest 环境不加载 .env → 这里补一个假地址
    process.env.COMFYUI_BASE_URL = 'http://127.0.0.1:8800';
    adapter = new ComfyUIVideoAdapter();
    await adapter.initialize();
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  afterAll(() => {
    delete process.env.COMFYUI_BASE_URL;
  });

  it('精准中断:请求体必须带 prompt_id(不误伤队列里其它任务)', async () => {
    mockFetcher(() => 200);
    await adapter.cancel('task-abc');
    const interrupts = calls.filter((c) => c.url.includes('/interrupt'));
    expect(interrupts.length).toBe(1);
    expect(interrupts[0].method).toBe('POST');
    expect(interrupts[0].body).toEqual({ prompt_id: 'task-abc' });
  });

  it('删历史必须用 POST /history + {"delete":[id]}(DELETE /history/{id} 是 405)', async () => {
    mockFetcher(() => 200);
    await adapter.cancel('task-abc');
    const historyCalls = calls.filter((c) => c.url.includes('/history'));
    expect(historyCalls.length).toBe(1);
    expect(historyCalls[0].method).toBe('POST');
    expect(historyCalls[0].url).not.toContain('/history/task-abc');
    expect(historyCalls[0].body).toEqual({ delete: ['task-abc'] });
    // 明确禁止旧的错误端点
    expect(
      calls.some((c) => c.method === 'DELETE' && c.url.includes('/history/')),
    ).toBe(false);
  });

  it('精准中断被拒绝(老版本)→ 回退全局中断,仍不抛错', async () => {
    mockFetcher((url, method) =>
      url.includes('/interrupt') ? 400 : 200,
    );
    await expect(adapter.cancel('task-abc')).resolves.toBe(true);
    const interrupts = calls.filter((c) => c.url.includes('/interrupt'));
    expect(interrupts.length).toBe(2); // 精准一次 + 全局回退一次
  });

  it('两步都失败也不抛错(取消是尽力而为)', async () => {
    mockFetcher(() => 500);
    await expect(adapter.cancel('task-abc')).resolves.toBe(true);
    // 仍应尝试了删历史
    expect(calls.some((c) => c.url.includes('/history'))).toBe(true);
  });
});
