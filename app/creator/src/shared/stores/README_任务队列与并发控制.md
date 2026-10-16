# 任务队列与并发控制

## 概述

前端全局任务队列，管理所有 AI 生成任务的生命周期，支持任务持久化（刷新不丢）和按模型变体的并发控制。

## 架构

```
用户操作 → addTask() → 检查并发 → running(执行中) → pollJobStatus(轮询) → completed/failed
                                              ↘ 超并发 → pending(排队中) → 槽位释放后自动调度
                                                     ↓
                                              localStorage 持久化 → 刷新恢复
```

## 任务状态流转

```
pending ──→ running ──→ polling ──→ completed
  │           │            │
  └───────────┴────────────┴──→ failed
```

| 状态 | 说明 |
|------|------|
| `pending` | 排队等待，尚未开始执行 |
| `running` | 正在执行（API 已提交） |
| `polling` | 正在轮询异步任务结果 |
| `completed` | 任务成功完成 |
| `failed` | 任务失败，含错误信息 |
| `cancelled` | 已取消 |

## 持久化

采用 **localStorage + 后端恢复** 双重保障：

### 第一层：localStorage

- **存储位置**：`localStorage`，key 为 `shotlib_task_queue`
- **保存时机**：每次 tasks 数组变化时自动写入
- **恢复时机**：store 初始化时自动读取
- **过期清理**：已完成/失败任务超过 24 小时自动丢弃
- **刷新处理**：running/polling/pending 状态任务标记为 failed（"页面刷新，任务中断"）

### 第二层：后端恢复（localStorage 被清除时兜底）

页面加载后 500ms，自动执行 `recoverInterruptedTasks()`：

1. 扫描所有标记为"页面刷新，任务中断"且带有 `metadata.jobId` 的任务
2. 调用 `GET /api/creator/script/job/:id` 查询 Bull 队列中的实际状态
3. 按实际状态恢复：

| 后端 job 状态 | 恢复操作 |
|-------------|---------|
| `completed` | 任务标记为 completed，填充结果 |
| `failed` | 任务标记为 failed，填入后端错误信息 |
| `active` / `waiting` / `delayed` | 任务恢复为 polling 状态，继续等待 |
| 不存在或网络错误 | 保持 failed 状态 |

**注意**：后端恢复依赖任务提交时在 `metadata` 中保存了 `jobId`。所有通过异步 API 提交的任务（返回 jobId 的）都会自动记录。

## 并发控制

### 配置来源

每个模型变体在 `backend/src/apps/portal/creator/shared/providers/{厂商}/model.json` 中定义：

```json
{
  "variants": [{
    "id": "doubao-seedream-4-0-250828",
    "concurrency": 1,
    "rpm": 100
  }]
}
```

- **concurrency**：该模型允许的最大同时执行任务数
- **rpm**：该模型每分钟最大 API 请求数

### 追踪机制

任务提交时通过 `modelVariant` 字段关联到具体模型变体：

```typescript
addTask({
  type: 'character-portrait',
  name: '生成角色形象照: 张三',
  status: 'running',
  modelVariant: 'doubao-seedream-4-0-250828', // 关联模型
});
```

### 核心 API

```typescript
// 获取指定 variant 当前运行中的任务数
getRunningCountByVariant(variantId: string): number

// 检查 variant 是否还能提交新任务
canSubmitForVariant(variantId: string, maxConcurrency: number): boolean

// React hook：获取 variant 活跃任务数
useVariantActiveCount(variantId: string): number

// React hook：获取全局活跃任务数（左下角徽标）
useActiveTaskCount(): number
```

### 使用示例

```typescript
import { useTaskQueueStore, canSubmitForVariant } from '@/shared/stores/taskQueueStore';

const handleGenerate = async () => {
  const variantId = 'doubao-seedream-4-0-250828';
  const maxConcurrency = 1; // 从 model.json 读取

  if (!canSubmitForVariant(variantId, maxConcurrency)) {
    message.warning('当前模型任务已满，请等待已完成任务后重试');
    return;
  }

  const { addTask, completeTask, failTask } = useTaskQueueStore.getState();
  const taskId = addTask({
    type: 'character-portrait',
    name: `生成形象照: ${character.name}`,
    status: 'running',
    modelVariant: variantId,
  });

  try {
    const result = await generateApi();
    completeTask(taskId, result);
  } catch (err) {
    failTask(taskId, err.message);
  }
};
```

## UI 组件

### 左下角任务计数

`GlobalFloatingButtons.tsx` — 浮动按钮显示活跃任务数：
```
[⏳] 当前任务(N)
```
点击打开任务面板。

### 任务面板

`LogPanel.tsx` — 抽屉式面板，两个标签页：

1. **AI 模型请求日志** — 按模型/状态筛选的 API 请求记录
2. **生成任务队列** — 全部任务列表，支持：
   - 按状态筛选（全部/活跃/已完成/失败）
   - 查看任务详情（耗时、轮询次数、错误信息）
   - 清除已完成 / 清除全部

每个任务卡片显示：状态图标（动画/勾/叉）、任务名称、类型标签、进度条、错误信息。

## 任务类型一览

| 类型 ID | 说明 |
|---------|------|
| `script-generate` | 剧本生成 |
| `script-parse` | 剧本解析 |
| `character-avatar` | 角色头像生成 |
| `character-views` | 角色多视图生成 |
| `character-fullbody` | 角色全身照生成 |
| `character-portrait` | 角色形象照生成 |
| `character-expand` | 角色扩图 |
| `scene-image` | 场景图片生成 |
| `episode-generate` | 片段生成 |
| `episode-video` | 片段视频生成 |
| `first-frame` | 首帧生成 |
| `last-frame` | 尾帧生成 |
| `frame-expand` | 帧扩图 |
| `shot-reference` | 分镜参考图生成 |
| `shot-generation` | 分镜生成 |
| `music-generate` | 音乐生成 |
| `mtv-*` | MTV 相关任务（首尾帧/头像/场景/形象照/视频/语音识别/片段） |
| `ad-*` / `advertisement-*` | 广告相关任务 |

## 文件清单

| 文件 | 说明 |
|------|------|
| `app/creator/src/shared/stores/taskQueueStore.ts` | 任务队列 store（状态 + 持久化 + 并发控制） |
| `app/creator/src/shared/components/ui/GlobalFloatingButtons.tsx` | 左下角浮动按钮 |
| `app/creator/src/shared/components/ui/LogPanel.tsx` | 任务面板（含请求日志） |
| `backend/src/apps/portal/creator/shared/providers/*/model.json` | 厂商模型配置（含并发/RPM） |
