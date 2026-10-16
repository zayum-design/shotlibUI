# shotlib 开源版(剧本生成短剧)

从 [shotlib](https://shotlib.com) 商业版派生的开源版本:**剧本 → 分集 → 场景/分镜 → AI 视频** 全流程短剧创作工具。

- ✅ **完全无登录**:零用户体系,数据全部挂固定 `member_id`,打开即用
- ✅ **无积分/支付/订阅**:所有生成调用零门槛放行
- ✅ **技术架构与商业版一致**:NestJS 11 + React 19 + Vite + Zustand + PostgreSQL
- ✅ **Docker Compose 一键启动**

> 本仓库由商业版仓库机械派生(见下文「与商业版的关系」),不是独立维护的 fork。

## 功能

| 模块 | 说明 |
|------|------|
| 剧本工作流 | 粘贴剧本 → AI 解析分集/场景 → 角色形象 → 分镜提示词 → 逐镜头生成图片/视频 |
| 即时创作 | 无剧本快速模式,场景卡片式编辑与生成 |
| 多供应商 AI | DeepSeek / Moonshot / MiniMax / 火山引擎 / 阿里百炼 等,模型清单由后端 `model.json` 配置驱动 |
| 资产管理 | 项目资产库、参考图、角色一致性(形象照 + 三视图) |
| 任务面板 | 生成任务悬浮球,进度与失败重试 |

不包含:后台管理、会员/订阅、积分/支付、素材库、平台发布、音乐/MV/广告等其它创作形态。

## 快速开始(Docker Compose)

前置要求:Docker 20.10+。

```bash
git clone https://github.com/<your-org>/shotlibUI.git
cd shotlibUI
cp .env.example .env          # 填写至少一个 AI 供应商 Key
docker compose up -d --build
```

打开 http://localhost:8080 即可开始创作。

服务构成:

| 服务 | 说明 |
|------|------|
| `db` | PostgreSQL 16,数据卷 `db-data` 持久化;后端默认自动建表(`DB_SYNCHRONIZE=true`),无需迁移 |
| `backend` | NestJS 后端(:3000);本地上传存卷 `uploads/` |
| `creator` | 前端 nginx(:8080),静态资源 + `/api`、`/uploads` 反代 |

停止/清理:`docker compose down`;连数据卷一起清理:`docker compose down -v`。

### 本地开发(不用 Docker)

一键脚本(自动装依赖、建库、拉起前后端;端口被占时强杀重启):

```bash
./dev.sh            # 部署并启动(后端:3001 前端:5175)
./dev.sh stop       # 停止
./dev.sh restart    # 强制重启
./dev.sh status     # 查看状态
./dev.sh logs       # 跟踪日志
```

手动方式:

```bash
# 后端(需本机 PostgreSQL,首次自动建 shotlib_oss 库,自动建表)
cd backend && npm install && npm run start:dev

# 前端(:5175,/api 代理到 localhost:3001,勿用默认 3000 会打到商业版)
cd app/creator && npm install && VITE_API_PROXY_TARGET=http://localhost:3001 npm run dev
```

## 配置

全部配置经根目录 `.env` 注入(模板见 `.env.example`):

- **AI Key**:`DEEPSEEK_API_KEY` / `MOONSHOT_API_KEY` / `MINIMAX_API_KEY` / `VOLCENGINE_API_KEY` / `ALIYUN_DASHSCOPE_API_KEY` / `NANO_BANANA_API_KEY` / `APIYI_API_KEY` / `SUNO_API_KEY`,按所用模型填写,留空则对应模型不可用
- **上传**:`UPLOAD_MODE=local`(默认,容器卷)或 `oss`(阿里云 OSS,填 `OSS_*` 变量)
- **队列**:`REDIS_ENABLED=false`(默认,同步调用);异步队列需自行扩展 compose 增加 Redis

模型清单(供应商、模型 ID、计费描述)由各供应商目录下的 `model.json` 单一配置源驱动,新增供应商只需加目录 + 配置,不改业务代码。

## 目录结构

```
backend/            NestJS 后端
  src/apps/portal/creator/   短剧创作应用(drama / workspace / shared)
  src/core/                  基础设施(数据库、通用过滤器/拦截器)
app/creator/        React 19 + Vite 前端
  src/modules/create/drama/  短剧工作流 + 即时创作
  src/shared/                共享组件/状态/API
docker-compose.yml  编排入口
```

## 与商业版的关系

本仓库是商业版(私有仓库)的**可重复派生物**:

- 商业版是唯一事实源;本仓库代码由 `oss-sync` 机制机械派生(白名单拷贝 + 接缝文件替换 + `OSS-REMOVE` 块剥离),派生过程不做任何理解式改写
- 无登录/无计费通过统一接缝实现:后端鉴权守卫恒通过、计费策略为 Noop;前端 authStore 为本地桩
- 因此**请勿在本仓库直接修 bug 或加功能**——改动应提交到商业版,再重新派生;否则下次同步会被覆盖

### 二次开发铁律(开源版新增功能必读)

1. **禁止修改同步白名单内的任何文件**(清单见商业版 `oss-sync/manifest.json`):后端 `backend/src/{core,mock}`、`creator/{guards,interceptors,shared,modules/drama,modules/workspace}`、`assets/{prompts,presets}/drama`;前端 `src/{app,shared}`、`modules/create/{drama,generate}`;两端构建配置与接缝文件(authStore/billing/guard/AppRouter 等)。这些文件每次同步都会被商业版**整文件覆盖**,`rsync --delete` 还会删除其中的新增文件——没有任何警告。
2. **新增功能必须另起新文件,且不得复制商业版已有文件再改**。允许区域:
   - 后端新模块:`backend/src/apps/portal/creator/modules/<新目录>/` —— module-scanner 运行时自动加载,无需改任何聚合文件
   - 前端新功能:`app/creator/src/modules/<新目录>/`(以挂进现有页面的组件形态交付;AppRouter 是接缝文件不可改,新页面路由需回商业版加)
   - 根目录脚本/文档/配置任意(如 dev.sh)
3. **同步是单向的**(商业版 → 开源版)。`sync.sh` 第 0 步守卫会在同步前检查白名单文件的本地修改并中止;确认放弃时才 `FORCE=1` 强制。

## License

[Apache-2.0](LICENSE)
