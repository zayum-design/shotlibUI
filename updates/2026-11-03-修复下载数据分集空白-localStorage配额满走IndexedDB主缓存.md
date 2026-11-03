# 2026-11-03 修复:下载数据时第1/2集空白(localStorage 配额满导致缓存链路断裂)

## 问题现象

build-stable 环境(5177)`/create/drama/workflow/:projectId?step=5` 点击「下载数据」:

```
[workflowStore] 加载第1集数据失败: QuotaExceededError: Failed to execute 'setItem' on 'Storage':
Setting the value of 'sl_u1_shotlib_workflow_..._episode_1' exceeded the quota.
[workflowStore] 加载第2集数据失败: ...(同上 episode_2)
```

导出的 zip 中第1集、第2集数据空白。

## 定位过程

1. 报错文案 `加载第N集数据失败` 精确命中 `workflowStore.sync.episode.ts` 的
   `loadAllEpisodesFromServer`(全量加载分集到本地缓存)。
2. 该函数**只写 localStorage**(`userStorage.setItem`),单集数据体积超过剩余配额时
   `QuotaExceededError` → 该集缓存整体缺失。
3. 导出侧 `buildCompleteProjectData`(useWorkflowSync.ts)读缓存时**也只读 localStorage**,
   不读 IndexedDB;虽有后端回退,但回退依赖 `episodeIdMap` 有值,本次未兜住 → 导出空白。
4. 关键不对称:项目里 `saveEpisodeDataToStorage`/`loadEpisodeDataFromStorage`
   早就是「IndexedDB 主写主读 + localStorage 降级备份」双写模式,
   唯独「下载数据」链路(`loadAllEpisodesFromServer` 写、`buildCompleteProjectData` 读)
   两边都绕开了 idb。

## 修复方案

对齐到既有双写模式,改动 2 个文件:

### 1. `app/creator/src/modules/create/drama/workflow/stores/workflowStore.sync.episode.ts`

`loadAllEpisodesFromServer` 循环体内:
- 序列化一次,先写 `idbStorage`(主缓存,配额大),再写 `userStorage`(降级备份);
- 两处写入各自独立 try/catch,localStorage 配额满只降级不再视为该集加载失败;
- `loadedCount` 以「至少一处写成功」计数;localStorage 失败日志带 payload 体积(KB),便于排查配额。

### 2. `app/creator/src/modules/create/drama/workflow/hooks/useWorkflowSync.ts`

- `buildCompleteProjectData` 读缓存改为走统一入口 `loadEpisodeDataFromStorage`
  (idb 优先、localStorage 兜底),不再直接 `userStorage.getItem`;
- `applyCloudWorkflowData` 恢复分集数据到缓存处,同样补 idb 主写
  (此前只写 localStorage,配额满时恢复的数据读不回来);
  注意该回调是**同步签名**,idb 写用 `.catch()` 兜住而非 `await`
  (初版误加 await 被 `tsc -b` 报 TS1308,已修正)。

## 二次核查

- **风险点**:idb 写失败仅告警不阻断;localStorage 失败不再导致该集空白;
  `loadEpisodeDataFromStorage` 与全局读路径(加载秒开)完全一致,无新旧缓存口径分裂。
- **影响面**:`loadAllEpisodesFromServer` 唯一调用方是「下载数据」按钮;
  `buildCompleteProjectData` 读入口语义不变(同 key、同 JSON 结构);
  非目标路径零改动。
- **验证**:`npx tsc -b`(与 build 脚本同口径)全量通过,0 错误
  (教训:`tsc --noEmit -p tsconfig.json` 不覆盖 tsconfig.app.json 引用项目,会漏检)。
- 真实验证:stable 环境(5177)需重新跑 `build-stable.sh` 重建前端后,
  在 `step=5` 点「下载数据」,确认控制台不再出现配额报错、zip 内第1/2集数据完整。
