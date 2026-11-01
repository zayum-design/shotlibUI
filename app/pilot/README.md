# shotlib pilot（app/pilot）

短剧**全流程独立前端**：建立项目 → 剧本生成/校验 → 剧本分解 → 角色头像/形象照/多视图 → 场景/道具 → 关系网/故事背景确认 → 片段分解 → 逐片段确认+视频生成 → 合成整集。

## 独立性边界

- 复用 `backend`（:3000）**同一套 HTTP 接口**，后端零改动；
- **不 import `app/creator` 的任何代码**，前端私有契约（类型/prompt 拼接/包装剥层）以复制方式落在 `src/contracts/`；
- 入库形状与 creator 完全一致，pilot 创建的项目可用 creator 重新打开继续编辑。

## 开发

```bash
npm install
npm run dev        # http://localhost:5178，/api 代理到 http://localhost:3000
```

后端目标可用 `VITE_API_PROXY_TARGET` 覆盖（如 build 环境 3002）。

## CORS 注意

dev 走 vite 代理**无跨域问题**。若生产部署为独立域名（非私网/localhost），需后端配置
`CORS_ALLOWED_ORIGINS` 放行该 origin（后端 dev 模式全放行、私网 origin 天然放行）。

## 目录

```
src/
├── api/          # HTTP 封装与各业务端点（剥层/超时/重试）
├── contracts/    # 从 creator 复制的类型/prompt 契约/参考装配链
├── persistence/  # 项目创建/保存/加载（入库链路）
├── tasks/        # 独立任务系统（jobId 轮询/同步直返/视频两阶段）
├── steps/        # 十二步向导 UI
└── video/        # 视频提交链路（reference_image 默认）
```
