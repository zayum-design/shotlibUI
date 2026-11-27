# 2026-11-26 modules 目录整理——归位错位文件、统一 creative 层级

> 范围:`app/creator/src/modules/` 目录分类整理。**零逻辑改动**,只移动文件 + 更新 import。
> 整理尺度经用户确认:只归位明显错位的文件,不动 `drama/workflow`、`pilot`、`mobile` 内部结构。

---

## 一、背景与诊断

`modules/create` 下目录分类混乱,共 6 个问题点:

| # | 问题 | 原位置 |
|---|------|--------|
| 1 | 会员管理页混在「创作」域下 | `create/admin/MembersPage.tsx` |
| 2 | 创建入口一族散落 3 处(3 个单文件目录,互相引用却不同目录) | `create/pages/CreateEntryPage.tsx`、`create/components/CreatePageModals.tsx`、`drama/components/DramaProjectList.tsx` |
| 3 | creative 比照 drama 多套一层 `workflow/`,结构不一致 | `creative/pages` + `creative/workflow/{api,components,hooks,stores}` |
| 4 | 工具函数裸放模块根 | `generate/refTagUtils.ts` |
| 5 | 数据文件混进组件目录 | `instant/components/{data.ts,characterData.ts}` |
| 6 | agent 技能手册(唯一事实源)混在 src 源码树 | `drama/skill/pilot-auto-run/SKILL.md` |

依赖关系核查(移动前完成):

- `admin`、`creative` 仅被 `App.tsx` 引用 → 可自由移动;
- `CreateEntryPage` → `CreatePageModals` + `DramaProjectList` 共 3 处内部引用,外部仅 `App.tsx`;
- `useDramaPresets`(drama 根部 hooks)仅被 instant 引用,语义是 drama 域共享 hook → **不动**;
- `generate/refTagUtils` 共 3 处引用(1 外部 2 内部);
- `instant` 的 `data.ts` 是 `characterData.ts` 的兼容再导出,仅 `CreateCharacterDialog.tsx` 引用;
- `SKILL.md` 零代码引用(源码里只有注释提及),但 `.claude/skills/pilot-auto-run/SKILL.md`(项目级)
  与 `~/.claude/skills/pilot-auto-run/SKILL.md`(用户级)都是**指针文件**,指向 src 里的唯一事实源,
  移动后必须同步改指向,否则 skill 触发后找不到手册。

## 二、目标结构

```
modules/
├── admin/
│   └── MembersPage.tsx                  ← #1 上移出 create
└── create/
    ├── entry/                           ← #2 三文件合一族
    │   ├── CreateEntryPage.tsx
    │   ├── CreatePageModals.tsx
    │   └── DramaProjectList.tsx
    ├── creative/                        ← #3 压平,与 drama/workflow 结构对齐
    │   ├── api/creativeApi.ts
    │   ├── components/steps/CreativeIdeaInput.tsx
    │   ├── hooks/useCreativeVideoTypes.ts
    │   ├── pages/CreativeWorkflowPage.tsx
    │   └── stores/creativeStore.ts
    ├── generate/
    │   ├── types.ts                     (不动——模块根 types.ts 是惯例)
    │   ├── api/  components/  stores/
    │   └── utils/refTagUtils.ts         ← #4 归位
    └── drama/
        ├── hooks/useDramaPresets.ts     (不动——drama 域共享 hook)
        ├── workflow/  pilot/  mobile/   (不动——内部结构自洽)
        ├── instant/
        │   ├── data/
        │   │   ├── characterData.ts     ← #5 归位
        │   │   └── data.ts              (兼容再导出,随迁)
        │   └── components/  hooks/  pages/  utils/
        └── (skill/ 目录已清空移除)

docs/skills/pilot-auto-run/SKILL.md       ← #6 手册迁至仓库级文档目录
```

## 三、逐文件改动

### 3.1 文件移动(12 个,git 识别全部为 R 重命名、历史保留)

| 原路径 | 新路径 | 方式 |
|--------|--------|------|
| `create/admin/MembersPage.tsx` | `modules/admin/MembersPage.tsx` | git mv |
| `create/pages/CreateEntryPage.tsx` | `create/entry/CreateEntryPage.tsx` | mv(未跟踪文件) |
| `create/components/CreatePageModals.tsx` | `create/entry/CreatePageModals.tsx` | mv(未跟踪文件) |
| `create/drama/components/DramaProjectList.tsx` | `create/entry/DramaProjectList.tsx` | git mv |
| `creative/workflow/api/` → | `creative/api/` | git mv(整目录) |
| `creative/workflow/components/` → | `creative/components/` | git mv(整目录) |
| `creative/workflow/hooks/` → | `creative/hooks/` | git mv(整目录) |
| `creative/workflow/stores/` → | `creative/stores/` | git mv(整目录) |
| `generate/refTagUtils.ts` | `generate/utils/refTagUtils.ts` | git mv |
| `instant/components/characterData.ts` | `instant/data/characterData.ts` | git mv |
| `instant/components/data.ts` | `instant/data/data.ts` | git mv |
| `drama/skill/pilot-auto-run/SKILL.md` | `docs/skills/pilot-auto-run/SKILL.md` | git mv |

遗留空目录已删除:`create/pages`、`create/components`、`create/admin`、`create/drama/components`、
`creative/workflow`、`drama/skill`。工作区原有未提交修改(DramaProjectList、SKILL.md 为 RM 状态)
内容原样保留,零丢失。

### 3.2 import 更新(10 处)

| 文件 | 改动 |
|------|------|
| `src/app/App.tsx` | `create/pages/CreateEntryPage` → `create/entry/CreateEntryPage`;`create/admin/MembersPage` → `modules/admin/MembersPage` |
| `create/entry/CreateEntryPage.tsx` | `create/drama/components/DramaProjectList` → `create/entry/DramaProjectList`;`create/components/CreatePageModals` → `create/entry/CreatePageModals` |
| `creative/pages/CreativeWorkflowPage.tsx` | `../workflow/components/steps/CreativeIdeaInput` → `../components/steps/CreativeIdeaInput` |
| `shared/components/ui/ShotEditModal.tsx` | `generate/refTagUtils` → `generate/utils/refTagUtils` |
| `generate/stores/generateSessionStore.ts` | `../refTagUtils` → `../utils/refTagUtils` |
| `instant/components/CanvasSceneCard.tsx` | `generate/refTagUtils` → `generate/utils/refTagUtils` |
| `instant/components/CreateCharacterDialog.tsx` | `./data` → `../data/data` |

### 3.3 指针文件同步(2 个 SKILL.md,共 7 处指向)

- **项目级 `.claude/skills/pilot-auto-run/SKILL.md`**:标题、手册路径代码块、「要改 skill 内容」提示,
  共 2 处旧路径 → `docs/skills/pilot-auto-run/SKILL.md`;
- **用户级 `~/.claude/skills/pilot-auto-run/SKILL.md`**:标题、手册路径代码块、查找顺序 2 条、
  shell 定位脚本 2 条路径、「要改 skill 内容」提示,共 5 处旧路径同步更新。

`updates/*.md` 历史文档里的旧路径**有意不改**(记录的是当时事实)。memory
`pilot-auto-run-skill-created.md` 已同步标注迁移。

## 四、二次核查

1. **逐风险点评估**:
   - 纯文件移动 + import 字符串替换,无逻辑改动,无边界条件/竞态/性能影响面;
   - `data.ts` 与 `characterData.ts` 同迁至 `instant/data/`,其内部 `./characterData` 相对引用
     因同级目录**层数不变,零修改**(刻意让两文件同目录);
   - creative 压平:`{pages,stores,hooks}` → `{api,components/steps}` 的相对引用全部保持
     原层数(workflow 层移除前后对称),仅 1 处跨层引用需改,已改;
   - 未跟踪文件(`CreateEntryPage.tsx`、`CreatePageModals.tsx`)用 mv 移动,不丢内容。
2. **影响面 grep**:全仓扫描旧路径
   (`create/admin/MembersPage`、`create/pages/CreateEntryPage`、`create/components/CreatePageModals`、
   `create/drama/components/DramaProjectList`、`creative/workflow`、`generate/refTagUtils`、
   `components/data`、`components/characterData`、`drama/skill/pilot-auto-run`),
   `src/` 内**零残留**(`AppRouter.tsx` 命中的 `/create/creative/workflow/:projectId` 是路由 URL
   非文件路径);仅历史 updates 文档按设计保留旧写法。
3. **独立验证**:`npx tsc --noEmit -p tsconfig.app.json` **退出码 0,零错误**(import 路径解析
   错误会以 TS2307 报出,零错误即路径全部有效)。
4. **git 重命名识别**:`git status` 12 个移动全部识别为 `R`(其中 `DramaProjectList.tsx`、
   `SKILL.md` 为 `RM`——带着未提交修改一起迁移,内容零丢失)。

## 五、验证结果与遗留

- 类型检查:`tsc --noEmit` 通过(0 错误);
- **未跑 vite build / 未启动 dev 服务**(按约定由用户重启 dev.sh 自行实测:进入
  `/create` 入口页 → 建/打开短剧项目、创意工作流页、会员管理页三个入口即可覆盖全部移动面);
- 前端纯路径重构,后端零改动,无需重启后端。
