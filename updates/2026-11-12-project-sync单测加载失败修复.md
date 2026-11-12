# project-sync 单测加载失败修复(商业版残留 import + mock 停留在旧 API)

> 日期:2026-11-12
> 触发:推送前跑全量后端单测,发现 `project-sync.service.spec.ts` **suite 加载失败**
> (自仓库首版提交 `114b934` 起就存在,一直没人跑过所以没暴露)

---

## 一、定位:失败分两层,都是 spec 自身的债,**生产代码零问题**

### 1.1 第一层:加载期——import 了开源版已剔除的「音乐项目」

```
● Test suite failed to run
  Cannot find module './services/music-project.service'
```

事实链(逐条核实):

| 检查项 | 结论 |
|---|---|
| `services/music-project.service.ts` 存在吗? | ❌ 不存在(`services/` 下只有 9 个 service,无 music) |
| `ProjectSyncService` 需要它吗? | ❌ 不需要。构造函数只有 6 个依赖:project / episode / dramaEpisode / instantProject / snapshot / userPreference |
| `ProjectSyncModule` 注册它了吗? | ❌ 没有。模块注释写明「开源版……**已剔除 music / mv2 / ad2(商业版创作形态)**」 |
| 三个 music 实体存在吗? | ❌ 不存在(`entities/` 下无 creator-music-project*) |
| 全仓还有谁引用 music? | **只有这个 spec 自己**(grep `MusicProjectService` / `CreatorMusicProject` 全后端仅命中该文件) |

⇒ 结论:该 spec 是从商业版整文件拷来的,当初做 oss-sync 整文件替换时**漏掉了它**,
它的音乐部分在开源版根本不存在。修复方向是**删掉 spec 里的 music 残留**,
而不是新建音乐服务(那是把商业版形态反向塞回开源版,方向反了)。

### 1.2 第二层:跑起来之后,mock 与断言停留在旧实现

删完 import 后 DI 又缺 `ModelConfigService`(`InstantProjectService` 的第 9 个依赖)。
补上后又暴露 2 个用例失败,都是 **mock/断言没跟上生产代码演进**:

| 失败信息 | 生产代码实际做法 | spec 里的旧写法 |
|---|---|---|
| `dramaQb.getManyAndCount is not a function` | `project.service.ts:273` 用 query builder 分页 `getManyAndCount()` | mock 的 QB 只有 `getMany`;用例还 mock 着早已不用的 `findAndCount` |
| `this.projectRepo.softRemove is not a function` | `project.service.ts:431` 用 `softRemove()`(实体有 `@DeleteDateColumn`,写 `deleted_at`) | mock 没有 `softRemove`;断言还在查 `save({status:'deleted'})` |

⇒ 关键佐证:`CreatorProjectEntity` **根本没有 `status` 字段**。
旧断言验证的是一个**在生产代码里已不存在的行为**(当年是写 status,后来改成软删除)。
这种「断言停留在旧行为」的用例一旦跑起来就会失败——只是因为它从未被跑过。

---

## 二、改法(只动 1 个文件:spec)

### 2.1 移除开源版不存在的 music 残留

- 删 `MusicProjectService` 的 import / provider;
- 删 3 个 music 实体的 import、3 个 repo mock provider、3 个 `module.get` 赋值、3 个 `let` 声明;
- 依据:music 变量在所有 `it()` 测试体内**从未被使用**,纯导入残留。

### 2.2 补 `ModelConfigService`(显式 mock,不做隐式兜底)

```ts
{
  // InstantProjectService 的依赖：只用于从 model.json 收集「合规数据 key」。
  // 本 spec 不测该逻辑，用空清单 mock 让单测与厂商 model.json 内容解耦
  // （真实实现会读磁盘 provider 配置，配置一变单测行为就可能漂移）。
  provide: ModelConfigService,
  useValue: { getAllModelConfigs: () => [] },
}
```

选 mock 而非真实实现的原因:真实 `ModelConfigService` 会 `path.resolve(__dirname)` 读磁盘上的
各家 provider `model.json`,单测行为会随厂商配置内容漂移——那是**配置联调**,不是单测。

### 2.3 把 mock 与断言对齐当前生产实现

- `mockRepo()` 补 `softRemove` / `recover`(TypeORM 软删除/恢复 API);
- QB mock 补 `withDeleted` / `getManyAndCount`(默认 `[[], 0]`,与真实默认行为一致);
- `getProjects` 用例改为 mock QB 链返回 `getManyAndCount` 结果(并补 `updated_at`,
  生产代码按它排序);
- `deleteProject` 用例改为断言 `softRemove` 被调用,标题同步改成「应走 softRemove 软删除」。

---

## 三、二次核查

| 风险点 | 核查方式 | 结论 |
|---|---|---|
| 是否改动生产代码? | `git diff --stat` | ❌ 未改,只动 spec 一个文件 |
| 删掉的 music 依赖是否真无人用? | 全后端 grep `MusicProjectService` / `CreatorMusicProject` / `music-project` | 只有该 spec 自己引用 ✓ |
| mock 补的方法是否与生产调用一致? | grep `project.service.ts` / `instant-project.service.ts` 的 QB 与 repo 调用 | `softRemove`/`recover`/`getManyAndCount`/`withDeleted` 均为真实 TypeORM API ✓ |
| 断言改成 `softRemove` 会不会把测试改"松"? | `expect(projectRepo.softRemove).toHaveBeenCalledWith(project)` | 仍精确断言入参 + 两个缓存失效调用,未放松 ✓ |
| `getProjects` 用例是否可能假通过? | drama 列表**只**能从 `getManyAndCount` 流出 | 非空列表与 total 都依赖真实链路 ✓ |

---

## 四、真实验证结果

| 项目 | 修复前 | 修复后 |
|---|---|---|
| 本 spec | suite 加载失败(0 用例) | **13 passed / 13 total** |
| 全量后端单测 | 1 failed suite(该文件) | **全部通过,0 failed** |
| 类型检查 | 该文件报 `Cannot find module` | 无类型错误 |
| 生产构建 | — | `tsc --noEmit -p tsconfig.build.json` 通过(本次未改生产代码) |

A/B 对照(同一棵树上还原原文件 vs 应用修复):
`557 passed / 1 failed suite` → `570 passed / 0 failed suite`,**净增 13 个用例且全部转绿**。

---

## 五、附带发现(不在本次改动范围,仅记录)

1. **单测总数在会话期间持续增长(41 → 44 → 46 suites)**:工作区有**其他进程在并发写入**,
   陆续新增了 `comfyui-video.pika.spec.ts`、`comfyui-image.h3image.spec.ts`、
   `episode-subject.util.spec.ts`、`prompt-loader.service.ts.spec.ts` 等未跟踪 spec。
   ⇒ 跑全量单测时若数字对不上,先看是不是有新文件进场,别误判成回归。

2. **`ai-model.service.ts` 的 NUL 字节**:仍在模板字符串内作分隔符(HEAD 与工作区一致),
   属存量状态,本次未动。

3. 另有 3 个 spec 的**类型**报错(`base.adapter.stream-resume` / `ai-job.processor.ir-error` /
   `minimaxh3-ir.force-reprocess`)与 HEAD 完全一致,非本次引入;且 `tsconfig.build.json`
   排除 `**/*spec.ts`,不影响生产构建。
