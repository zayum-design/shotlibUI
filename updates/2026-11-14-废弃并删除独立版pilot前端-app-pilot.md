# 废弃并删除独立版 pilot 前端（app/pilot）

> 日期：2026-11-14
> 决定：用户明确指示「app/pilot 已经弃用，删除」「git 相关的都清除」。

---

## 一、背景

pilot（短剧全流程创作向导）最初是**独立前端**（`app/pilot/`，端口 5178/5179/5180），
2026-11-03 起已整合进 creator（`app/creator/src/modules/create/drama/pilot/`，
路由 `/pilot/:projectId` + 头部二维码按钮），独立版仅作调试对照通道保留。
本次按用户指示彻底废弃并删除独立版。

## 二、删除清单（git 跟踪部分）

| 对象 | 说明 |
|------|------|
| `app/pilot/`（48 个跟踪文件 + node_modules/dist 残留，211 MB） | 独立版前端本体 |
| `pilot.sh` | 独立版启动脚本（dev/build/stable × 5178/5179/5180），仅服务于 app/pilot |
| `.claude/skills/drama-autopilot-dev/` | Claude Code 指针文件，指向下方权威手册 |
| `app/creator/src/modules/create/drama/skill/drama-autopilot-dev/` | **权威执行手册**（SKILL.md + references/api-contract.md + references/persistence-contract.md） |

**为什么连 `drama-autopilot-dev` skill 一起删**：该 skill 的唯一目标就是「新建 `app/pilot/`
独立 vite+React+TS 工程（端口 5178），不得 import app/creator 的任何 store/组件/hook」，
其铁律第 2 条就是要求建独立工程。app/pilot 废弃后，这个 skill 不仅无用，
还会让后续会话按它**重新造一个已废弃的独立应用**——属于会误导未来工作的残留，故一并删除。

**保留**：`pilot-auto-run` skill（执行型 skill，跑的是 creator 内嵌 pilot，不依赖 app/pilot），
`.claude/skills/pilot-auto-run/` 与 `app/creator/src/modules/create/drama/skill/pilot-auto-run/` 两处都在。

## 三、连带清理

| 对象 | 处理 |
|------|------|
| `.gitignore` 的 `.pilot-dev/` 条目 | 删除（该运行目录已随 pilot.sh 一并废弃） |
| `build-stable.sh:193` 注释里的「绝不静默顺延到 5178」 | 改为「绝不静默顺延到其它端口」（5178 已无占用方，注释里的锚点失效） |
| `.pilot-dev/` 运行目录（pid/日志） | 已随删除清空 |
| 5178 上的 pilot dev server 进程 | 已停（PID 51173，工作目录确认是 `app/pilot`） |

**残留**：`updates/` 下 14 篇历史文档仍提到 app/pilot（2026-11-01 ~ 2026-11-12 的实施记录）。
**故意保留**——它们是带日期的历史记录，删掉等于抹掉当时的决策轨迹（其中
`2026-11-03-pilot整合进creator模块.md` 明确写了「用户明确要求不得删除独立版」，
现在被本篇推翻，两篇并存才能看出这个反转）。需要一并清掉的话再说。

## 四、二次核查

- **无引用残留**：全仓 git 跟踪文件（除 `updates/` 历史外）grep `app/pilot|pilot.sh|5178`
  仅剩两处误报/失效注释，均已处理：
  - `volcengine/docs/README_2026-07-09-可用模型.md:834` 的 `<span id="7e451788">`——「5178」是随机锚点 id 的巧合子串，非引用
- **creator 不依赖独立版**：creator 内嵌 pilot（`app/creator/src/modules/create/drama/pilot/`）
  是 2026-11-03 的**源码复制**产物，自带 store/api/contracts，不 import app/pilot 任何文件；
  删除独立版不影响它（类型检查通过即证）。
- **类型检查**：creator `tsc -b --noEmit` 0 错；backend `tsc -p tsconfig.build.json --noEmit` 0 错
- **后端零改动**：本次未动任何后端文件（pilot 一直只用现有 HTTP 接口）

## 五、对使用者的影响

- 独立 pilot 调试通道（5178）不再可用；creator 内的 `/pilot/:projectId` 路由与二维码入口**不受影响**
- `pilot-auto-run` skill 仍可用于无人值守跑完整流程（走 creator 内嵌 pilot）
- 如需独立前端，后续应基于 creator 内嵌模块另做规划，不再复用 `app/pilot` 这个路径
