# 校验修改「分镜」与「videoPrompt」分家 → 幽灵分镜修复

> 日期：2026-11-10
> 触发：用户反馈片段1 的 IR 优化结果里有句台词「我老公的前女友挺着肚子找上门，我花一上午弄清楚真假，不应该吗？」，但在页面片段1 的分镜里找不到，怀疑是分镜提示词显示不全。

---

## 一、现象与定位

### 1.1 结论先行

不是「显示不全」，而是数据库里 `shots`（页面分镜）与 `videoPrompt`（IR/视频提交用的综合提示词）**本身就不一致**：

| 字段（`creator_drama_scene_data.data`） | 内容 | 分镜数 |
|---|---|---|
| `shots` | 分镜1(3s) + 分镜2(8s) | **2 个** |
| `rawVideoPrompt` | 分镜1(3s) + 分镜2(8s)，与 shots 完全一致 | **2 个** |
| `videoPrompt` | 分镜1(3s) + 分镜2(5s) + **分镜3(7s)** | **3 个** |

那句台词躺在 `videoPrompt` 的「分镜3」里。而：

- **页面分镜列表**读 `episode.shots`（`EpisodeShotListSection.tsx` → `generateShotPrompt(shot)`）→ 只有 2 个分镜 → 找不到台词；
- **IR 优化**读 `episode.videoPrompt`（`comfyui-video.adapter.ts:442` 把提交提示词传给 `minimaxH3Ir.resolveForSubmit`，`buildUniversalReferenceRequest` 用 `episode.videoPrompt` 打底）→ 还是 3 个分镜 → 结果里保留了被删的分镜3。

IR 缓存 `minimaxh3_prompt_cache`（`episode_id=ee81930d…`，13:13 更新）的 `prompt_snapshot` 也是 3 个分镜，与当前 `videoPrompt` 一致，印证 IR 读的是 videoPrompt 而非 shots。

### 1.2 根因链

分镜 3→2 的「重新生成」把 `shots` 和 `rawVideoPrompt` 都写成了 2 个（`rawVideoPrompt` 与 shots 时长 3s/8s 完全一致，是同一处 `enrichSingleEpisode` 同时写出的），但 `videoPrompt` 没跟着变，仍停在旧的 3 个分镜。能制造「只改 videoPrompt、不碰 shots 和 rawVideoPrompt」这个特征的唯一路径是「校验修改」的 `applyEpisodePromptChanges`：

```ts
if (u.field === 'videoPrompt') {
  next.videoPrompt = u.newValue;   // ← 只写 videoPrompt + htmlPrompt
  next.htmlPrompt = toHtml(u.newValue);
}
```

完整触发机制（`EpisodePromptReviewButton.tsx` 的 `flattenChanges`）：

1. 用户删掉分镜3 → shots 3→2、videoPrompt 3→2（正常一致）；
2. 用户跑「校验修改」，LLM 收到 2-shot 的 videoPrompt + 2 个 shots；
3. LLM 把 videoPrompt 重写回 3 个分镜（同时返回 3 个 shots）；
4. `flattenChanges` 对比：videoPrompt 字段有 diff（2→3 shot）→ 生成 videoPrompt 变更 item；而第 3 个 shot 的 id 在现有 shots 里匹配不到 → `if (!existingShot) continue;` 被**静默丢弃**；
5. 用户勾选应用 → `applyEpisodePromptChanges` 用 3-shot 覆盖 videoPrompt，shots 仍是 2 个 → 分家。

本质是 **`videoPrompt` 被当作可独立编辑的字段，而它本应是 `shots` 的派生值**。

---

## 二、方案（方案1）

在 `applyEpisodePromptChanges` 里，凡涉及 `videoPrompt` 字段变更或分镜变更，统一从 `shots` 重建 `videoPrompt` / `rawVideoPrompt` / `htmlPrompt`，与 `useShotEditor`、`regenerateEpisodeShotsByDescription` 的既有重建方式对齐，让 `videoPrompt` 永远是 `shots` 的派生值。

- LLM 想改分镜内容 → 走 shot 级变更（改 `prompt`/`referencePrompt`）→ shots 变 → 重建 videoPrompt，内容一致；
- LLM 只改 videoPrompt 字段（含加/减分镜）→ 不采用其返回值，改为从 shots 重建 → 幽灵分镜被杜绝。

---

## 三、逐文件改动

### `app/creator/src/modules/create/drama/workflow/stores/workflowStore.script.ts`（3 处）

| 位置 | 改动 |
|---|---|
| 顶部 import | `import { saveWorkflowStateToLocal } from '../utils/workflowUtils'` → 追加 `generateShotPrompt` |
| `applyEpisodePromptChanges` 的 `epFieldUpdates` 循环 | `videoPrompt` 分支由「直接覆盖 `next.videoPrompt = u.newValue; next.htmlPrompt = toHtml(...)`」改为 `continue` 跳过，并在循环前新增 `const hasVideoPromptChange = epFieldUpdates.some((u) => u.field === 'videoPrompt')` |
| `applyEpisodePromptChanges` 的 shot 变更之后、`return next` 之前 | 新增重建块：`hasVideoPromptChange || shotUpdates.length` 时，`next.shots?.length` 非空则 `map` 重建 `videoPrompt`（用 `generateShotPrompt(s)`）、`rawVideoPrompt`（用 `generateShotPrompt({ ...s, prompt: s.rawPrompt || s.prompt })`）、`htmlPrompt = toHtml(next.videoPrompt)`；shots 为空则三者清空 |

核心代码：

```ts
if (hasVideoPromptChange || shotUpdates.length) {
  if (next.shots?.length) {
    next.videoPrompt = next.shots
      .map((s: any, i: number) => `【分镜${i + 1} | ${s.duration}s】${generateShotPrompt(s)}`)
      .join('\n\n');
    next.rawVideoPrompt = next.shots
      .map((s: any, i: number) => `【分镜${i + 1} | ${s.duration}s】${generateShotPrompt({ ...s, prompt: s.rawPrompt || s.prompt })}`)
      .join('\n\n');
    next.htmlPrompt = toHtml(next.videoPrompt);
  } else {
    next.videoPrompt = '';
    next.rawVideoPrompt = '';
    next.htmlPrompt = '';
  }
}
```

---

## 四、二次核查

1. **边界条件**：shots 为空 + videoPrompt 变更 → 走 else 分支清空三者；只有 videoPrompt 变更、shots 非空 → 跳过 LLM 值、从 shots 重建；只有 shot 变更 → shots 更新后重建；两者兼有 → 先应用 shot 再重建（用最新 shots）。均无空引用。
2. **影响面**：仅 `applyEpisodePromptChanges` 一处，调用方仅 `EpisodePromptReviewButton.tsx:225`；`generateShotPrompt` 由 `workflowUtils.ts` 导出，`useShotEditor` 已在用，无循环依赖。非目标路径零改动。
3. **竞态/性能**：纯同步 `map`，无竞态、无 I/O，无性能影响。
4. **格式差异（既有，非本次引入）**：`generateShotPrompt` 输出「硬光光线」而 `enrichSingleEpisode` 输出「硬光」（灯光后缀差异），但这是 `useShotEditor` 重建路径的既有格式，且纯措辞差异不影响「videoPrompt 与 shots 同源」这一目标。
5. **已知取舍**：LLM 若只想改 videoPrompt 措辞而不改分镜结构，该措辞改动会被丢弃（因为 videoPrompt 从 shots 派生）。这是方案1「单一事实源」的固有语义，LLM 要改内容应改 shot 级 `prompt`。

---

## 五、验证

- **静态审查**：上述三处改动 diff 干净，逻辑与边界已逐条核对通过。
- **本次修复是预防性的**：它阻止「校验修改」今后再制造 videoPrompt/shots 分家，但**不会自动修复已分家的存量数据**。片段1 当前的 `videoPrompt`（3 个分镜）仍需由用户操作对齐——重新触发一次「校验修改」（重建 videoPrompt）、或手动删掉 videoPrompt 里多余的分镜3、或重新生成本片段分镜。
- 前端改动按约定交由用户在 dev/build 环境实测（不在本地浏览器自测）。
