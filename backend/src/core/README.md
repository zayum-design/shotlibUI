# Core 核心基础设施层### auth

认证授权：JWT 配置（`jwt.config.ts`）供扫码票据 mobile.module 使用。

## 职责范围

Core 层是系统的技术底座，**完全无业务逻辑**，只提供通用的横切关注点和技术设施。

## 设计原则

1. **零业务依赖**：Core 不依赖任何业务应用（apps/*）
2. **可复用**：任何 NestJS 项目都可以直接复用 core 层
3. **稳定**：接口保持向后兼容

## 包含模块

### common

通用横切关注点：

| 文件 | 职责 |
|------|------|
| `decorators/public.decorator` | 公开接口装饰器（跳过 JWT 认证） |
| `decorators/cli-public.decorator` | CLI 公开接口装饰器 |
| `decorators/current-user.decorator` | 当前用户注入装饰器 |
| `decorators/roles.decorator` | 角色装饰器 |
| `filters/http-exception.filter` | 全局 HTTP 异常过滤器 |
| `interceptors/response.interceptor` | 全局响应拦截器（统一包装） |

### auth

认证授权：JWT 配置（`jwt.config.ts`）供扫码票据 mobile.module 使用。

### database

数据库基础设施：

| 文件 | 职责 |
|------|------|
| `seeder.ts` | 数据库种子数据脚本 |

## 使用规范

- 所有应用统一通过别名引用：`@core/common/decorators/public.decorator`
- 禁止在 core 中引入任何 apps/ 下的模块或实体
