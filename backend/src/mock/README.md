# Mock 模拟服务

开发环境下模拟各厂商 API 响应，避免消耗配额和等待时间。通过环境变量开关控制，不影响生产代码。

## 目录结构

```
src/mock/
├── README.md                          # 本文档
├── volcengine/                        # 火山引擎
│   └── video-mock.module.ts           # 视频生成 Mock
└── aliyun/                            # 阿里云
    └── video-mock.module.ts           # 视频生成 Mock（仅拦截阿里云模型）
```

## 使用方式

### 1. 开启 Mock

在 `.env.development` 中设置开关：

```bash
# 火山引擎视频 Mock
VIDEO_MOCK_ENABLED=true

# 阿里云视频 Mock
ALIYUN_VIDEO_MOCK_ENABLED=true
```

两者可独立开启，同时开启时阿里云模型由阿里云 mock 响应，其余模型由火山引擎 mock 响应。

### 2. 注册 Mock 模块

在目标业务的 `*.module.ts` 中导入：

```typescript
import { VideoMockModule } from '@mock/volcengine/video-mock.module';

@Module({
  imports: [
    // ... 其他模块
    VideoMockModule,
  ],
})
export class XxxModule {}
```

### 3. 启动服务

```bash
cd backend && npm run start:dev
```

关闭 Mock 只需将环境变量设为 `false` 或删除即可恢复正常 API 调用。

## 已有 Mock 服务

| 目录 | 模块名 | 控制变量 | 匹配规则 | 功能 |
|------|--------|----------|----------|------|
| `volcengine/` | `VideoMockModule` | `VIDEO_MOCK_ENABLED` | 所有模型 | 拦截视频生成/查询接口，3 秒后返回模拟视频 |
| `aliyun/` | `AliyunVideoMockModule` | `ALIYUN_VIDEO_MOCK_ENABLED` | 模型 ID 以 `wan` / `happyhorse` 开头 | 拦截阿里云视频生成/查询接口，3 秒后返回模拟视频 |

> **执行顺序**：阿里云拦截器先于火山引擎执行。若请求模型匹配阿里云，由阿里云 mock 响应；否则透传给火山引擎 mock 或真实 API。两者可独立开启/关闭，互不干扰。

## 错误模式

每个 Mock 服务支持通过 `*_MOCK_ERROR` 环境变量切换错误场景，用于测试前端的错误处理逻辑：

| 值 | 行为 | 测试场景 |
|----|------|----------|
| `none`（默认） | POST 成功 → GET 轮询 3 秒后返回 completed + videoUrl | 正常流程 |
| `create-fail` | POST 直接返回 `success: false` | 创建任务失败，前端显示错误提示 |
| `task-fail` | POST 成功 → GET 轮询返回 `status: failed` | 任务执行失败，前端显示失败状态 |
| `timeout` | POST 成功 → GET 轮询永远返回 `status: running` | 任务超时，前端显示超时提示/重试按钮 |

配置示例：

```bash
# 火山引擎 Mock + 创建失败
VIDEO_MOCK_ENABLED=true
VIDEO_MOCK_ERROR=create-fail

# 阿里云 Mock + 任务失败
ALIYUN_VIDEO_MOCK_ENABLED=true
ALIYUN_VIDEO_MOCK_ERROR=task-fail
```

## 新增 Mock 接口

### 在已有厂商目录下扩展

直接在对应拦截器中添加新的路由匹配即可，无需新建文件。例如在 `VideoMockInterceptor.intercept()` 中新增：

```typescript
// 新增：拦截图片生成接口
if (req.method === 'POST' && /\/api\/creator\/episode\/[^/]+\/image/.test(req.path)) {
  return of({
    success: true,
    data: { imageUrl: 'https://example.com/mock-image.png' },
  });
}
```

### 新增厂商 Mock（参考 `aliyun/video-mock.module.ts`）

1. 创建子目录和模块文件：

```
src/mock/
└── aliyun/
    └── image-mock.module.ts
```

2. 按模板编写拦截器：

```typescript
import { Injectable, Module, Global } from '@nestjs/common';
import { APP_INTERCEPTOR } from '@nestjs/core';
import type { NestInterceptor, ExecutionContext, CallHandler } from '@nestjs/common';
import { of } from 'rxjs';

@Injectable()
class ImageMockInterceptor implements NestInterceptor {
  intercept(context: ExecutionContext, next: CallHandler) {
    if (process.env.IMAGE_MOCK_ENABLED !== 'true') {
      return next.handle();
    }

    const req = context.switchToHttp().getRequest();

    // 在此添加路由匹配和 mock 响应逻辑
    if (req.method === 'POST' && req.path === '/api/xxx') {
      return of({ success: true, data: { /* mock 数据 */ } });
    }

    return next.handle();
  }
}

@Global()
@Module({
  providers: [{ provide: APP_INTERCEPTOR, useClass: ImageMockInterceptor }],
})
export class ImageMockModule {}
```

3. 在 `tsconfig.json` 中确认路径别名 `@mock/*` 已配置（已配置则跳过）。
4. 在目标业务模块中导入并注册。
5. 在 `.env.development` 中添加对应的环境变量开关。

## 响应格式

所有 Mock 响应需遵循项目统一格式：

```typescript
// Mock 返回
{ success: true, data: { /* 业务数据 */ } }

// 经全局 ResponseInterceptor 包裹后，前端实际收到：
{ code: 200, message: 'success', data: { success: true, data: { /* 业务数据 */ } } }
```

## 注意事项

- Mock 拦截器使用 `@Global()` 装饰器，通过 `APP_INTERCEPTOR` 全局注册，无需在 Controller 中单独声明
- 环境变量检查必须在 `intercept()` 第一行，不匹配时直接 `return next.handle()` 透传
- 路由匹配使用 `req.path`（不含 query string），建议用正则表达式
- 新增厂商时在 `src/mock/<厂商>/` 下创建独立子目录，保持结构清晰
