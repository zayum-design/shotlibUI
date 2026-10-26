# 2026-10-25 功能:画风预览图 ComfyUI 批量生成(150 张全覆盖) + agent-types.json 子风格/画风大补全

> 需求:①「选择电影风格」中动漫画风分格缺失太多,各主风格画风也偏少——数据补全;
> ②画风预览图不再手工下载,用 dev/stable 的 ComfyUI qwen 图片模型批量生成;
> ③生成脚本入库 `tests/` 长期复用。

## 一、数据补全(backend/src/assets/presets/drama/workflow/agent-types.json)

### 动漫 anime 子风格 5 → 17(+12,每个含 10 条 hotScripts)

新增:异世界穿越/悬疑推理/运动竞技/搞笑日常/青年深度/恐怖惊悚/音乐偶像/
战争史诗/美食料理/国创仙侠/灵异神怪/合家欢冒险。
原 5 个(少年热血/少女浪漫/机甲科幻/日常治愈/黑暗悬疑)与 hotScripts 全保留。

### 画风总览 69 → 144(本次补全)→ 150(现值,含 3D 系)

| 主风格 | 画风 | 备注 |
|---|---|---|
| anime | 9 → 24 | +15:骨头社/SHAFT/MADHOUSE/东映赛璐璐/EVA/今敏/汤浅政明/大友克洋/90年代OVA/国风水墨/3DCG/美漫波普/哥特暗黑/复古少女漫/彩铅手绘(后续另日再 +6 个 3D 系,见下) |
| 其余 10 个主风格 | 6 → 12 各 +6 | realism/naturalism/romanticism/surrealism/noir/sci_fi/thriller/comedy/historical/anthropomorphic,按各自气质定制(如 noir 补雨巷霓虹/百叶窗光影/地下铁等) |
| anime 3D 系(另日新增) | +6 | anime_3d_pixar/dreamworks/disney/illumination/guoman/animegame,详见《2026-10-25-动漫画风按标准电影分类重排》文档 |

### ⚠️ 二次核查抓到的坑:id 与既有 subStyles 同名

新增画风 `realism_urban`/`realism_rural`/`comedy_satire` 与**已有子风格**同名。
`style-preset.service.ts getStylePromptHint` 查找顺序 subStyle 优先,选画风会命中子风格
promptHint 造成语义错位。已重命名:`realism_urban_scape`/`realism_rural_land`/`comedy_satire_art`。
**教训:agent-types.json 加 id 前先全局查重(subStyles+artStyles 合并查)。**

同步事项:src 与 dist 两份 JSON 都要更新(controller 优先读 `dist/assets/...`);
后端进程内存缓存(`cachedAgentTypes`)不自动失效,**改完必须重启后端**。
前端消费(ScriptInput/SimplifiedEpisodeFlow)按数组渲染/取 `[0]`,纯追加零回归。

## 二、画风预览图 ComfyUI 批量生成(150 张全覆盖)

### 链路
直接复用后端 comfyui 适配器同一套 API 协议(未走后端进程,独立脚本直连 ComfyUI):
`POST /prompt` 提交(qwen-image-t2i 工作流,`__PROMPT__/__WIDTH__/__HEIGHT__/__SEED__/__STEPS__`
占位符注入)→ 轮询 `/history/{id}` → `/view` 下载 → PIL LANCZOS 降采样 216×216 覆盖 PNG。

### 关键参数与踩坑

- **提示词模板(核心)**:固定主体「一男一女并排站立正中央,半身像+完整场景」,
  风格词只来自各画风 promptHint——第一版提示词不带固定主体,150 张图构图随机
  (有的纯风景/有的单人肖像),风格无从横向对比,**全部作废重生成**。
- **固定种子 20261023**:全系列同种子,构图尽量一致只变风格。
- 参数:1024×1024,steps=20,cfg=4,euler/simple,约 26 秒/张,150 张约 65 分钟。
- **占位符注入注意**:t2i 工作流无 LoadImage 节点,只有 5 个占位符;图生图(edit)才有 `__IMAGE_1__`。
- **baseUrl 带 api_key 的拼路规则**:路径必须插在 query 前
  (`host/view?api_key=...&filename=...`),复刻 `comfyui-api.ts joinComfyUrl` 逻辑,
  直接 `${base}/view?xxx` 会把路径拼进 query 导致 404。
- 保留手工置入的 9 张原 anime 预览图(1152×1152 高清,浏览器自动缩放无需处理)。

### 服务器地址(脚本 BASE_URL 一行切换)
- stable(当前默认):`http://xn-e.suanjiayun.com:61070?api_key=sk-...`(同 `backend/.env.stable`)
- dev 备用:`http://xn-e.suanjiayun.com:62890?api_key=sk-...`(同 `backend/.env.development`)

## 三、脚本入库 tests/gen-artstyle-previews.py

`/tmp` 临时脚本已被系统清理过一次,**已入库仓库**并做长期化改造:
- 路径全部改为仓库相对(以脚本自身位置推算 REPO_ROOT),仓库挪位可跑
- 断点续跑:状态文件 `/tmp/preview_gen_state.json`(id→ok/error),重跑自动跳过已完成
- 日志:`/tmp/preview_gen.log`

```bash
python3 tests/gen-artstyle-previews.py --test              # 试 1 张验证链路
python3 tests/gen-artstyle-previews.py                     # 全量(跳过已完成)
python3 tests/gen-artstyle-previews.py --only=id1,id2      # 指定 id 强制重生成(忽略状态)
```

### 新增画风的完整流程(三步)
1. `agent-types.json` 加画风定义(id 全局查重!)
2. `python3 tests/gen-artstyle-previews.py --only=<新id>` 生成预览图
3. `artStylePreviews.ts` 补 import+映射(未收录则按钮纯文字兜底,不报错);
   同步 src→dist 两份 JSON,重启后端

## 四、涉及文件
- `backend/src/assets/presets/drama/workflow/agent-types.json`(数据补全,dist 同步)
- `app/creator/src/assets/art-styles/*.png`(150 张预览图)
- `app/creator/src/modules/create/drama/workflow/utils/artStylePreviews.ts`(9→150 映射,由 JSON 自动生成)
- `tests/gen-artstyle-previews.py`(生成脚本入库)

## 附:映射文件再生成脚本(临时,未入库)
`artStylePreviews.ts` 由 JSON 推导生成(import 变量名 camelCase 转换+按 id 排序),
本次生成逻辑在会话临时脚本中,如需再跑可参考本文件第二节链路重写,或手工增量补。
