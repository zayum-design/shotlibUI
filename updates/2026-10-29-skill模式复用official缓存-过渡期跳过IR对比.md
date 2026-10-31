# 2026-10-29 skill 模式复用 official 缓存——过渡期跳过 IR 对比

## 背景

`MINIMAXH3_IR_BACKEND=skill` 已启用:H3 片段提示词改由本地文本大模型按 MiniMax 官方开源
h3-prompt-writing skill 改写,不再调 MiniMax 云端 IR(按素材计费,r2v 片段一条 ¥5-7)。

但此前 `minimaxh3_prompt_cache` 表内已积累大量 `ir_backend=official` 的优化产物
(ir_processed=true)。原设计里「行可用比较含 backend 相等校验」——切换到 skill 后旧
official 行**整体失效一次**,全部片段会用 skill 重跑一遍 IR 改写:

- skill 改写本身耗时(本地文本模型一次改写数十秒),批量生成时预热/提交都被拖慢;
- 已付费的 official 优化结果直接作废,浪费。

## 本次改动(过渡方案,v2 修订)

**口径:缓存表已有 official 产物(ir_processed=true)即无条件直接复用——不做任何对比
(快照/变体/时长/画幅/参考签名全部跳过),直接用 official 提示词生成视频,不回跑 IR、
不覆盖表行。** 即使片段换了模型变体/改了提示词,也复用旧 official 产物(过渡需求原文:
「直接使用,不再进行 IR 的对比」)。

> **v1 教训(08:24 事故)**:v1 实现保留了快照/变体一致性校验,意图是防脏复用;结果
> build 库切换变体(turbo→r2v)+提示词变化的 49 个 official 行被判失效,用 skill 重跑并
> **覆盖了 official 产物**(official 387→338)。已从 08:20 备份精确恢复 49 行(仅恢复
> 「备份时是 official、现变 skill」的行,存量 56 个 skill 行不动)。v2 改为完全跳过对比。

具体修改(全部在厂商层 `backend/src/apps/portal/creator/shared/providers/comfyui/`,
公共层零改动,符合厂商隔离铁律):

1. `minimaxh3-ir.service.ts` `resolveForSubmit()`:取到表行后**最前置**判断——
   `ir_processed=true 且 ir_backend=official` → 直接返回 `processed_prompt`,不进入
   missReasons 任何校验。
2. `minimaxh3-ir.service.ts` `isRowUsable()`:同口径前置返回 true(预热路径
   `preprocessEpisode` 走同一判定),official 行不再做任何对比。
3. 命中日志:`[IR复用] episode=xxx 过渡期v2:命中 official 缓存(跳过全部对比),直接用
   official 提示词生成视频`。
4. 原「IR 后端一致」严格校验两处**暂时注释**保留(non-official 行仍生效);文件头注释与
   `minimaxh3-prompt-cache.entity.ts` 的 `ir_backend` 字段注释同步标注过渡期例外。

## 未受影响的行为(二次核查,v2)

- `ir_processed=false` 的 official 行(提示词/帧被修改后未重新优化)不复用,照常走当前后端重跑;
- 表行不存在 / skill / openh3 行:快照/变体/时长/画幅/参考媒体签名不一致仍判失效,防脏复用;
- task_id 续查仍仅 official 后端启用(在途云端任务不给 skill 模式续查,语义未变);
- `upsertRow` 只在真正重新优化时落表,复用路径不改写 `ir_backend`;
- official/skill/openh3 三后端自身逻辑零变化;
- **过渡期已知风险(v2 接受)**：片段换模型变体/改提示词后,official 旧产物仍被直接复用,
  生成视频用的是旧提示词的 official 优化结果——过渡期结束恢复严格口径即消除。

## 如何验证

build/dev 环境重启后端后,对已生成过(表里有 official 行)的片段重新提交视频,看日志:

- 命中:`[IR复用] ... 过渡期v2:命中 official 缓存(跳过全部对比),直接用 official 提示词生成视频`;
- 未命中会打印 `[resolveForSubmit] 表行不可用,重新优化: <原因>`,按原因排查。

## 如何回退(过渡期结束)

### 方式一:备份文件直接覆盖(推荐)

改动前的原始文件已备份到 `backup/2026-10-29_082047_skill复用official-改动前/`
(已校验:备份 = 当前文件剥离本次 4 处过渡改动,且保留了更早的未提交修改,与 git HEAD 不同属正常)。
直接覆盖即可:

```bash
cp "backup/2026-10-29_082047_skill复用official-改动前/minimaxh3-ir.service.2026-10-29_082047.ts" \
   backend/src/apps/portal/creator/shared/providers/comfyui/minimaxh3-ir.service.ts

cp "backup/2026-10-29_082047_skill复用official-改动前/minimaxh3-prompt-cache.entity.2026-10-29_082047.ts" \
   backend/src/apps/portal/creator/shared/providers/comfyui/entities/minimaxh3-prompt-cache.entity.ts
```

注意:覆盖前确认这两个文件自备份后没有新的改动,否则应改用方式二只还原本次 4 处 hunk。

### 方式二:删过渡代码、取消注释(手工恢复)

删掉两处过渡前置分支、取消两处注释,恢复「切换后端全量重跑一次」的严格口径:

- `minimaxh3-ir.service.ts` `resolveForSubmit()`:`if (row) {` 块内标注「过渡期(2026-10-29 修订,v2)」
  的整段提前返回(official 行直接 `return row.processed_prompt!`);
- `minimaxh3-ir.service.ts` `isRowUsable()`:开头标注「过渡期v2」的 official 行直接 `return true` 段;
- `resolveForSubmit()` 中注释掉的
  `if ((row.ir_backend || 'official') !== IR_BACKEND) missReasons.push(...)`;
- `isRowUsable()` 中注释掉的 `(row.ir_backend || 'official') === IR_BACKEND &&`。

注释行均留有 `//` 原行,取消注释、删除过渡分支即恢复原语义。

## IR 产物补挂通用表演质量块+禁令块

**已独立成文**:见 [IR产物补挂通用表演质量块与禁令块-提交时尾部拼接不落库](2026-10-29-IR产物补挂通用表演质量块与禁令块-提交时尾部拼接不落库.md)
(核查发现 IR 系统性丢失表演质量块与反AI禁令块;方案=提交生成时拼尾部、不落库;
官方 387 存量行复用时自动补齐,无需重跑 IR)。

## 数据表备份(保险)

改动**不涉及表结构变更**(entity 仅注释),也不新增写表路径,但仍在改动前对
`minimaxh3_prompt_cache` 全表做了只读备份(pg_dump,`--inserts` 纯 INSERT 格式):

```
backup/2026-10-29_082047_skill复用official-改动前/
├── minimaxh3_prompt_cache.shotlib_local_dev.2026-10-29_082047.sql    # dev 库 278 行(其中 official+ir_processed=true 272 行——正是本次会被直接复用的数据)
├── minimaxh3_prompt_cache.shotlib_local_build.2026-10-29_082047.sql  # build 库 470 行
├── minimaxh3-ir.service.2026-10-29_082047.ts                         # 代码改动前原始文件
└── minimaxh3-prompt-cache.entity.2026-10-29_082047.ts                # 实体改动前原始文件
```

如需恢复数据(先确认目标库,必要时先停后端避免开着的前端自动同步反写):

```bash
psql -h localhost -U niujinhui -d shotlib_local_dev \
  -f "backup/2026-10-29_082047_skill复用official-改动前/minimaxh3_prompt_cache.shotlib_local_dev.2026-10-29_082047.sql"
```

## 全库备份(2026-10-29,三环境库)

同日对三个环境库做了全量备份(pg_dump `-Fc` 自定义格式,schema+数据):

```
backup/2026-10-29_082047_skill复用official-改动前/全库备份_2026-10-29_082047/
├── shotlib_local_dev.2026-10-29_082047.dump     4.8M(dev 库,3001/5175)
├── shotlib_local_build.2026-10-29_082047.dump   3.2M(build 库,3002/5176)
└── shotlib_local_stable.2026-10-29_082047.dump  2.8M(stable 库,3003/5177)
```

已用 `pg_restore -l` 校验均可解析。恢复方式(整库覆盖,危险操作,先停对应环境后端):

```bash
# 以 dev 库为例:先 drop 再 restore(或恢复到新库名核对后再切换)
dropdb -h localhost -U niujinhui shotlib_local_dev
createdb -h localhost -U niujinhui shotlib_local_dev
pg_restore -h localhost -U niujinhui -d shotlib_local_dev \
  --no-owner --no-privileges "backup/2026-10-29_082047_skill复用official-改动前/全库备份_2026-10-29_082047/shotlib_local_dev.2026-10-29_082047.dump"
```
