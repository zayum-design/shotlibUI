# ComfyUI 音乐工作流：线上版 vs 手动跑版

本目录有两份工作流，**用途完全不同，别拿错**：

| 文件 | 用途 |
|---|---|
| `ace-step-1.5-xl-sft.json` / `minimax-music3-t2m.json` | **线上版**：由后端适配器注入参数后提交（占位符 `__TAGS__`/`__CAPTION__` 等**由程序替换**） |
| `ace-step-1.5-xl-sft.manual.json` / `minimax-music3-t2m.manual.json`（同目录下，`.manual` 结尾） | **手动跑版**：给占位符填好**有效值**，可直接拖进 ComfyUI 网页界面运行 |

---

## ⚠️ 手动跑之前必读：两个最容易踩的坑

### 坑 1：不要直接跑线上版 JSON —— 占位符会被当成字面量

线上版里的 `__TAGS__` / `__CAPTION__` / `__LYRICS__` / `__BPM__` / `__KEYSCALE__` / `__LANGUAGE__` / `__SEED__` / `__DURATION__` / `__PREFIX__`
是**给程序替换的占位符**。手动跑时没人替换它们，ComfyUI 会把 `__TAGS__` 当成真正的 tags 提交 →
**模型完全收不到你的提示词**，出来的音乐与提示词毫无关系（听感上就是"提示词一点用都没有"）。

→ **手动跑请用同目录下 `.manual` 结尾的版本**（占位符已填好有效值）。

### 坑 2：MiniMax 的 `lyrics` 必须清空

官方 JSON 里 `lyrics` 默认带一整首英文歌（`[Intro]…[Verse]…[Chorus]…`）。
**不清空 → 模型会唱这首歌 → 必然出人声，器乐被压成伴奏**，看起来就是"配乐变成了有人声的歌"。

官方硬规则（`comfyui-test/minimax-音乐/MiniMax-Music-3-客户端调用说明.md`）：

| 节点 | 参数 | 要求 |
|---|---|---|
| 5 `MiniMaxMusic3TextEncode` | `lyrics` | **纯器乐填 `""`（空字符串，不要填 "no lyrics"）** |
| 5 | `caption` | 结构化元信息，见下 |
| 5 | `max_duration` | 最大时长（秒），上限 360；**模型可能自己提前收尾** |

### MiniMax 的 caption 格式（必须 5 个维度齐全）

```
Global Metadata: <流派>.<BPM> <调性>, <调式>. Mood: <情绪>. Instruments: <具体乐器>. Vocals: <人声；纯器乐写 none, instrumental>. Production: <制作/空间/混音>.
```

- `Instruments:` **必须写具体乐器名**（`solo dizi` / `guqin harmonics` / `low frame drum`）——
  写风格词或留空，模型就没有乐器可出（会出人声/空转）
- `Vocals:` 纯器乐写 `none, instrumental`
- 禁止角色姓名/剧名/台词/镜头术语；禁止具象音效词（rain/footsteps/heartbeat）；禁止不协和摩擦词与刺耳音色词

### ACE-Step 的 tags 格式（**一句话流**，与 MiniMax 完全相反）

```
Chinese period film underscore, solo dizi airy and sparing, pentatonic with a shadowed bianzhi, slow free-tempo rubato, bleak and restrained, cold aged woodwind timbre, dry narrow wooden room tone, clean articulate attacks, short clear note releases, no harsh overtones
```

- **禁止**分段标签（`Mood:` / `Instruments:` / `Production:` / `Lead:` / `Bed:` …）——
  实测会让频谱质心 362→1037Hz、高频占比 0.1→4.5%（比不写还刺耳）
- **末尾必须有发音质感句**：`clean articulate attacks, short clear note releases, no harsh overtones`
- **一次只写一个主奏乐器**
- 调式锚点必写（`E minor` / `pentatonic`）

---

## 手动跑的具体步骤

1. ComfyUI 界面 → `Workflow` → 载入（拖入 / Open）
   - MiniMax：`minimax-music3-t2m.manual.json`
   - ACE-Step：`ace-step-1.5-xl-sft.manual.json`
2. 改 **caption**（MiniMax，节点 5）或 **tags**（ACE-Step，节点 6）→ 换成你的描述
3. MiniMax：确认 **lyrics 为空字符串**（节点 5）
4. `Queue Prompt` → 产出在 `output/` 目录

## 线上链路是怎么保证正确的

后端适配器（`comfyui-music.adapter.ts` / `comfyui-music-minimax.adapter.ts`）用
`injectWorkflow()` 替换占位符，并且：

- **只注入会变的字段**：`tags` / `caption` / `lyrics` / `seed` / `duration` / `max_duration` / `bpm` / `keyscale` / `language` / `filename_prefix`
  （其余节点参数严格照抄官方 JSON，见 CLAUDE.md 铁律）
- **注入后校验不允许残留占位符**（`comfyui-workflow.ts` 的 `RESIDUAL_PATTERN`）——
  有残留直接抛错，不会把 `__XXX__` 发给 ComfyUI
- 提交前 `assertWorkflowWiring()` 自检接线（`7.seconds` 必须接 `["5",1]` 等）
- MiniMax 的 `lyrics` 固定注入 `""`（纯器乐）
