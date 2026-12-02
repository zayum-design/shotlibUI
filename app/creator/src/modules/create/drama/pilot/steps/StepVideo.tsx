import { useEffect, useMemo, useState } from 'react'
import { Button, Card, Empty, message, Radio, Select, Space, Switch, Tag, Tooltip, Typography } from 'antd'
import { GitBranch } from 'lucide-react'
import type { Episode } from '@/modules/create/drama/pilot/contracts/types'
import { usePilotStore } from '@/modules/create/drama/pilot/persistence/projectStore'
import { runVideoTask, addTask, updateTask, completeTask, failTask, useTaskStore } from '@/modules/create/drama/pilot/tasks/taskStore'
import { workerSleep } from '@/shared/utils/workerTimer'
import {
  fetchH3IrDetailApi,
  fetchH3IrStatusApi,
  generateEpisodeVideoApi,
  generateEpisodeVideoWithReferencesApi,
  preprocessH3IrApi,
} from '@/modules/create/drama/pilot/api/episodeApi'
import type { GenerateEpisodeVideoData, GenerateEpisodeVideoBody, GenerateEpisodeVideoWithReferencesBody } from '@/modules/create/drama/pilot/api/episodeApi'
import { buildUniversalReference } from '@/modules/create/drama/pilot/contracts/videoAssembly'
import { planVideoSubmit } from '@/modules/create/drama/pilot/video/submitVideo'
import type { VideoSubmitPlan } from '@/modules/create/drama/pilot/video/submitVideo'
import { isPilotComplianceRequired, ensurePilotEpisodeCompliance } from '@/modules/create/drama/pilot/video/compliance'
import { pilotDeriveEpisodeFromVideo, pilotPrepareDerivativeFirstFrame } from '@/modules/create/drama/pilot/video/derive'
import { getEpisodeVideoUrl } from '@/modules/create/drama/pilot/utils/episodeVideo'
import { VisualPromptEditor } from '@/shared/components/ui/VisualPromptEditor'
import IrDetailDialog from '@/modules/create/drama/pilot/components/IrDetailDialog'
import { normalizePromptMarkers } from './pilotPromptUtils'
import ModelSelect from './ModelSelect'

type Phase = 'idle' | 'generating' | 'done'

/**
 * 步骤12：逐片段视频生成（M5）——「合并预览 / 合成整集」已移至步骤13
 *
 * 流程（逐片段循环）：
 *  1. 「确认生成」（无需预览）→ 现场 buildPlan 装配参考+决策 → IR 预热门控（supports.context_ir
 *     模型，失败不阻断）→ runVideoTask 两阶段轮询 → videoUrl 写回 episodes[index].generatedVideoUrl。
 *  2. 已生成片段显示「重新生成」（同 buildPlan 直接提交）；「下一步」推进片段下标；
 *     最后一个片段后「下一步：合并预览」进入步骤13（连看 + 合成整集）。
 */
export default function StepVideo() {
  const {
    currentStep, gotoStep, markStepDone,
    projectId, characters, scenes, props, episodes,
    episodeMaxDuration, aspectRatio, subStyleHint, artStylePromptHint, artStyleVideoPrompt, models, videoModel,
    currentEpisodeNumber, creationMode,
    setOption, saveEpisodeData,
  } = usePilotStore()

  /** 当前片段下标 */
  const [index, setIndex] = useState(0)
  /** 当前片段所处阶段 */
  const [phase, setPhase] = useState<Phase>('idle')
  /** 预览文档（preview=true 响应） */
  /** 重新生成中（done 态下触发，独立于 phase，保证按钮 loading 不消失） */
  const [regenerating, setRegenerating] = useState(false)
  /** 片段衍生：一键衍生截尾帧/插片段中 */
  const [deriving, setDeriving] = useState(false)
  /** 衍生片段：生成前置截尾帧中 */
  const [preparingDerivative, setPreparingDerivative] = useState(false)

  const ep = episodes[index]

  // ===== 片段衍生（PC 版同款口径）：可见列表定位上一片段，第 1 个片段无承接对象不显示衔接区 =====
  const visibleEps = episodes.filter((e) => !e.deleted)
  /** 全部片段已出视频（按**可见**片段判定：软删除片段不应把「合成整集」永久按住） */
  const allGenerated = visibleEps.length > 0 && visibleEps.every((e) => !!getEpisodeVideoUrl(e))
  const visibleIndex = ep ? visibleEps.findIndex((e) => e.id === ep.id) : -1
  const canDerive = visibleIndex > 0
  const prevVisibleEp = canDerive ? visibleEps[visibleIndex - 1] : undefined
  const prevVideoUrl = prevVisibleEp ? getEpisodeVideoUrl(prevVisibleEp) : ''
  /** 衍生参考方式：缺省 'first_frame'（尾帧作图1首帧参照）；'video'=上一视频作视频延长接续 */
  const derivativeRefMode = ep?.derivativeRefMode ?? 'first_frame'

  // 切换片段：已有生成视频的直接置 done（视频常显），否则回到待预览
  useEffect(() => {
    setPhase(ep?.generatedVideoUrl ? 'done' : 'idle')
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [index, ep?.id])

  console.log('[pilot-step-12] 视频生成, 片段数:', episodes.length, '当前下标:', index, '阶段:', phase)

  /** 局部更新某个片段并写回 store（episodes 数组不可变更新） */
  const patchEpisode = (i: number, patch: Partial<Episode>) => {
    const next = episodes.slice()
    next[i] = { ...next[i], ...patch }
    setOption('episodes', next)
  }

  /** 切换到下一个片段：已生成的视频 URL 先落库（防刷新丢失），再重置阶段与提交计划 */
  const gotoNext = async () => {
    try {
      await saveEpisodeData()
    } catch (e) {
      console.warn('[pilot-step-12] 片段进度落库失败（不阻断推进）', e)
    }
    setIndex(index + 1)
    setPhase('idle')
  }

  /** 回退到上一个片段：同样先落库当前片段进度（刚生成完视频就回退也不丢 URL） */
  const gotoPrev = async () => {
    try {
      await saveEpisodeData()
    } catch (e) {
      console.warn('[pilot-step-12] 片段进度落库失败（不阻断回退）', e)
    }
    setIndex(index - 1)
    setPhase('idle')
  }

  /** 全局分辨率（顶部一次选择）：取全片段同步值，缺省 480p */
  const globalResolution = episodes[0]?.videoResolution || '480p'

  /**
   * 分辨率下拉选项：按当前所选视频模型的 supports.resolutions 生成（PC 同款口径），
   * 不再硬编码 480p/720p/1080p——否则会给不支持 1080p 的模型（如 H3 蒸馏档）
   * 递出选不上的档位，后端回退到 720p，用户侧却显示 1080p（口径不一致）。
   * 模型未声明 resolutions 时回退到 720p/1080p（与 getVideoResolutionOptions 一致）。
   */
  const resolutionOptions = useMemo(() => {
    const m = models.video.find((x) => x.id === (videoModel || ep?.model || ''))
    const list = m?.supports?.resolutions
    if (Array.isArray(list) && list.length > 0) {
      return list.map((r: unknown) => {
        const value = String(r)
        return { value, label: value }
      })
    }
    return [
      { value: '720p', label: '720p' },
      { value: '1080p', label: '1080p' },
    ]
  }, [models.video, videoModel, ep?.model])

  // ===== MiniMax H3 IR 优化标识（PC 版同款：✅ backend / ⚠️ 未优化） =====
  /** 片段 IR 状态缓存：episodeId → { irProcessed, backend }；null=无记录(未优化) */
  const [irBadgeMap, setIrBadgeMap] = useState<Record<string, { irProcessed: boolean; backend?: string } | null>>({})

  /** 批量载入全部片段 IR 状态：status 批量查 irProcessed，已优化的逐个查 detail 拿 backend（优化类型） */
  const loadIrBadges = async (eps: Episode[]) => {
    if (eps.length === 0) return
    try {
      const st = await fetchH3IrStatusApi(eps.map((e) => e.id))
      const map: Record<string, { irProcessed: boolean; backend?: string } | null> = {}
      await Promise.all(
        eps.map(async (e) => {
          const s = st.data?.[e.id]
          if (!s?.irProcessed) {
            map[e.id] = null
            return
          }
          try {
            const detail = await fetchH3IrDetailApi(e.id)
            map[e.id] = { irProcessed: true, backend: detail.data?.backend || undefined }
          } catch {
            map[e.id] = { irProcessed: true }
          }
        }),
      )
      setIrBadgeMap(map)
      console.log('[pilot-step-12] IR标识载入:', Object.values(map).filter(Boolean).length, '/', eps.length, '个已优化')
    } catch (e) {
      console.warn('[pilot-step-12] IR标识载入失败', e)
    }
  }

  // 进入步骤载入一次；片段集变化（重新分解）重载
  useEffect(() => {
    loadIrBadges(episodes)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [episodes.length])

  /** 当前片段是否支持 H3 Context-IR（按模型能力位 supports.context_ir 判定，与后端 isH3IrModel 同口径） */
  const isH3IrModel =
    models.video.find((x) => x.id === (ep?.model || videoModel || ''))?.supports?.context_ir === true
  const irBadge = ep ? irBadgeMap[ep.id] : undefined

  /**
   * 当前片段的参考图数量（H3 硬上限 9，超出会挤掉参考图 → 角色/场景绑定错位）。
   * 复用 buildUniversalReference 取真实装配结果——不复刻一份计数逻辑（7 类来源 + 去重 +
   * 分镜转换，复制必然与提交路径漂移）；它是纯函数，用 useMemo 缓存避免每次渲染重算。
   *
   * 返回 null = 计数未知（装配失败，如角色数据未加载被装配器拦截）→ 不显示任何标识，
   * 避免把「算不出来」误报成「0 张」或「正常」；返回 0 = 确实没有参考图（纯文生视频）。
   */
  const refImageCount = useMemo<number | null>(() => {
    if (!ep) return null
    try {
      const visible = episodes.filter((e) => !e.deleted)
      const prev = visible[visible.findIndex((e) => e.id === ep.id) - 1]
      const isVideoRefMode =
        !!ep.isDerivative && (ep.derivativeRefMode ?? 'first_frame') === 'video'
      const asm = buildUniversalReference(
        {
          episode: ep,
          characters,
          scenes,
          props,
          currentEpisodeNumber,
          maxTotalDuration: episodeMaxDuration,
          aspectRatio,
          styleHints: [artStyleVideoPrompt || undefined],
          // 创作模式：episode 级对白容量上限按模式取（三模式统一为物理上限 60）
          creationMode,
          derivativePrevVideoUrl:
            isVideoRefMode ? (prev?.generatedVideoUrl || '') : '',
          // 预览用途：抑制装配诊断日志，避免每次渲染刷屏
          silent: true,
        },
        models.video,
      )
      return asm.referenceImageUrls.length
    } catch {
      return null
    }
  }, [
    ep,
    episodes,
    characters,
    scenes,
    props,
    currentEpisodeNumber,
    episodeMaxDuration,
    aspectRatio,
    subStyleHint,
    artStylePromptHint,
    artStyleVideoPrompt,
    models.video,
  ])

  /** 参考图超出模型上限（H3 = 9，model.json supports.reference_image_max_count）时的警告文案 */
  const refImageLimit = useMemo(() => {
    const m = models.video.find((x) => x.id === (videoModel || ep?.model || ''))
    const max = Number(m?.supports?.reference_image_max_count)
    return Number.isFinite(max) && max > 0 ? max : 9
  }, [models.video, videoModel, ep?.model])

  /** 参考图超限警告（H3 节点 ref_images 硬上限 9，超出会挤掉参考图导致绑定错位） */
  const refImageOverflow = refImageCount !== null && refImageCount > refImageLimit
  /** IR 手动优化进行中的片段（防重入） */
  const [irBusy, setIrBusy] = useState<Record<string, boolean>>({})
  /** IR 详情弹窗（已优化点击查看，对齐 creator IrDetailDialog） */
  const [irDialogEp, setIrDialogEp] = useState<Episode | null>(null)

  /** 手动触发 IR 优化（未优化）/ 重新优化（已优化）：现场装配提交体取 IR 入参，与生成路径同口径 */
  const handleIrClick = async (episode: Episode, reprocess: boolean) => {
    if (irBusy[episode.id]) return
    try {
      const plan = buildPlanFor(episode)
      setIrBusy((m) => ({ ...m, [episode.id]: true }))
      // 重新优化先把标识回退为未优化（PC「重新IR优化」同口径）
      if (reprocess) setIrBadgeMap((m) => ({ ...m, [episode.id]: null }))
      await trackIrTask(episode, {
        videoPrompt: plan.body.videoPrompt,
        model: plan.body.model,
        duration: plan.body.duration,
        ratio: plan.body.ratio,
        firstFrameUrl: plan.body.firstFrameUrl,
        referenceImageUrls: plan.body.referenceImageUrls,
        referenceAudioUrls: plan.body.referenceAudios,
      }, { reprocess, source: 'manual' })
    } finally {
      setIrBusy((m) => ({ ...m, [episode.id]: false }))
    }
  }

  /** 顶部统一设置变更 → 同步到全部片段（保持全片段模型/分辨率一致） */
  const syncAllEpisodes = (patch: Partial<Episode>) => {
    setOption('episodes', episodes.map((e) => ({ ...e, ...patch })))
  }

  /** 装配参考 + 提交决策（确认生成/重新生成共用的提交计划，按当前片段） */
  const buildPlan = () => buildPlanFor(ep)

  // ===== 片段衍生交互（复刻 PC EpisodeCard 口径） =====

  /** 衍生片段开关：开启即（首帧参考方式）预截上一视频尾帧；关闭清除 firstFrame 三字段 */
  const handleDerivativeToggle = async (checked: boolean) => {
    if (!ep) return
    if (checked) {
      patchEpisode(index, { isDerivative: true })
      if (derivativeRefMode === 'first_frame') {
        setPreparingDerivative(true)
        try {
          const ok = await pilotPrepareDerivativeFirstFrame(ep.id)
          if (!ok) message.warning('截取上一视频尾帧失败，请先生成上一个视频')
        } finally {
          setPreparingDerivative(false)
        }
      }
    } else {
      patchEpisode(index, {
        isDerivative: false,
        firstFrameImageUrl: undefined,
        firstFrameImageAssetId: undefined,
        firstFrameSourceVideoUrl: undefined,
      })
    }
    // 开关状态持久化（best-effort，防刷新丢衍生标记）
    saveEpisodeData().catch((e) => console.warn('[pilot-step-12] 衍生开关落库失败（不阻断）', e))
  }

  /** 衍生参考方式切换：切到首帧参考且开关已打开时立即预截尾帧（幂等） */
  const handleDerivativeRefModeChange = (mode: 'video' | 'first_frame') => {
    if (!ep) return
    patchEpisode(index, { derivativeRefMode: mode })
    if (ep.isDerivative && mode === 'first_frame') {
      setPreparingDerivative(true)
      pilotPrepareDerivativeFirstFrame(ep.id)
        .then((ok) => { if (!ok) message.warning('截取上一视频尾帧失败，请先生成上一个视频') })
        .finally(() => setPreparingDerivative(false))
    }
    saveEpisodeData().catch((e) => console.warn('[pilot-step-12] 衍生方式落库失败（不阻断）', e))
  }

  /** 一键衍生：截当前片段视频尾帧 → 插入衍生片段 → 跳到新片段（PC deriveEpisodeFromVideo 同款） */
  const handleDerive = async () => {
    if (!ep) return
    setDeriving(true)
    try {
      const newEpisodeId = await pilotDeriveEpisodeFromVideo(ep.id)
      if (!newEpisodeId) {
        message.warning('片段衍生失败：请确认当前片段已生成视频')
        return
      }
      message.success('已在该片段后插入衍生片段')
      console.log('[pilot-step-12] 一键衍生完成, 跳转新片段:', newEpisodeId)
      // 新片段插在源片段之后 = 当前下标 + 1；useEffect 依 ep?.id/index 重置 phase 为 idle
      setIndex(index + 1)
    } catch (e) {
      console.error('[pilot-step-12] 片段衍生失败:', e)
      message.error(`片段衍生失败：${e instanceof Error ? e.message : String(e)}`)
    } finally {
      setDeriving(false)
    }
  }

  /** 衍生片段生成前置守卫：上一片段必须有已生成视频，且尾帧资产就绪（幂等，来源变了自动重截） */
  const guardDerivativeBeforeGenerate = async (target: Episode): Promise<boolean> => {
    if (!target.isDerivative) return true
    const visible = episodes.filter((e) => !e.deleted)
    const prev = visible[visible.findIndex((e) => e.id === target.id) - 1]
    if (!prev?.generatedVideoUrl) {
      message.warning('该片段开启了衍生模式，请先生成上一个视频')
      console.warn('[pilot-step-12] 衍生前置拦截：上一片段无已生成视频', target.id)
      return false
    }
    setPreparingDerivative(true)
    try {
      const ok = await pilotPrepareDerivativeFirstFrame(target.id)
      if (!ok) message.error('衍生首帧准备失败，已中止生成')
      return ok
    } finally {
      setPreparingDerivative(false)
    }
  }

  /** 按指定片段装配提交计划（buildPlan 与手动 IR 优化共用） */
  const buildPlanFor = (target: Episode | undefined) => {
    if (!target || !projectId) throw new Error('缺少片段或项目')
    // 衍生「参考视频=视频延长」方式：上一片段视频作为 reference_video（视频1）提交（公网 URL 原样，
    // 禁 asset://——AIGC 组视频资产传 asset:// 会被火山判 internal error 500）；「首帧参考」方式传空串，
    // 不提交上一视频，尾帧由装配侧作图1收集（非 context_ir 置顶图1 / context_ir 走 derivativeFirstFrames 后置）
    const isVideoRefMode =
      !!target.isDerivative && (target.derivativeRefMode ?? 'first_frame') === 'video'
    const visible = episodes.filter((e) => !e.deleted)
    const prev = visible[visible.findIndex((e) => e.id === target.id) - 1]
    const derivativePrevVideoUrl = isVideoRefMode ? (prev?.generatedVideoUrl || '') : ''
    // 参考装配（契约 §9 提交前步骤1-2）：优先级组装 referenceImageUrls + prompt 加工链
    const asm = buildUniversalReference(
      {
        episode: target,
        characters,
        scenes,
        props,
        currentEpisodeNumber,
        maxTotalDuration: episodeMaxDuration,
        aspectRatio,
        styleHints: [artStyleVideoPrompt || undefined],
        // 创作模式：episode 级对白容量上限按模式取
        creationMode,
        derivativePrevVideoUrl,
      },
      models.video,
    )
    // 提交决策：hasReferences → video-with-references，否则回退纯文生 video
    return planVideoSubmit(target.id, asm, {
      models: models.video,
      episodeNumber: currentEpisodeNumber,
      episodeIndex: index,
      projectId,
      // 全局设置（顶部统一选择，已同步到全部片段）：模型/分辨率全片段一致
      episodeModel: videoModel || ep.model || models.video[0]?.id || '',
      resolution: globalResolution,
      duration: ep.videoDuration,
      // 项目画幅：必须与片段分解时的 aspectRatio 同源（否则分镜构图与成片画幅不一致）。
      // 此前未传 → planVideoSubmit 回退硬编码 '9:16'，改画幅即分叉。
      ratio: aspectRatio,
      // 衍生片段标记：'video' 方式由提交决策注入「向后延续<Video 1>，画面无缝延续，」引导语
      isDerivative: target.isDerivative,
      derivativeRefMode: target.derivativeRefMode,
    })
  }

  /**
   * H3 Context-IR 服务追踪（PC 版同款）：任务面板登记「IR优化」条目，
   * 预热→cached/skipped 立即结算；processing 3s 轮询 /minimaxh3-ir/status 至
   * irProcessed（完成）/error（失败）；失败不阻断视频生成主流程。
   *
   * 与 PC 对齐的三处（2026-11-07）：
   *  ① 终态走 completeTask/failTask（回写后端 llm_tasks；此前只 updateTask → 后端行永远 running，
   *     PC 侧载入判「任务中断」，两端面板完全对不上）；
   *  ② 条目名/来源标记与 PC 同款：`IR优化: {标题}`、`IR复用: {标题}`+irCached、
   *     metadata.irSource（manual=手动优化 / prewarm=生成前预热）→ 面板来源标签一致；
   *  ③ 建单带 modelVariant（面板显示模型标签 + 后端 model_id 落库）。
   */
  const trackIrTask = async (
    episode: Episode,
    body: Parameters<typeof preprocessH3IrApi>[1],
    opts?: { reprocess?: boolean; source?: 'manual' | 'prewarm' },
  ) => {
    const taskId = addTask({
      type: 'episode-ir',
      name: `IR优化: ${episode.title}`,
      status: 'polling',
      modelVariant: body.model,
      metadata: {
        episodeId: episode.id,
        projectType: 'drama',
        stage: 'IR优化中',
        irSource: opts?.source ?? 'manual',
        irReprocess: opts?.reprocess === true,
      },
    })
    try {
      const pre = await preprocessH3IrApi(episode.id, { ...body, reprocess: opts?.reprocess })
      const status = pre.data?.status
      if (status === 'cached') {
        // 缓存命中 = 本次没有真正调用模型（零计费）：条目改名标注「复用」，面板上可一眼分辨
        // （与 PC 同款；否则同名「IR优化」条目会让人误以为又优化了一遍）
        updateTask(taskId, {
          name: `IR复用: ${episode.title}`,
          metadata: { ...(useTaskStore.getState().tasks.find((t) => t.id === taskId)?.metadata ?? {}), irCached: true },
        })
        completeTask(taskId, { ir: 'cached' })
        console.log('[pilot-step-12] IR预热命中缓存:', episode.title)
        return
      }
      if (status === 'skipped') {
        // skipped = 未执行（模型/后端不具备 IR 条件），不是失败也不是用户取消
        updateTask(taskId, { status: 'cancelled', error: '当前模型或 IR 后端配置不可用，未执行优化' })
        console.log('[pilot-step-12] IR预热跳过:', episode.title)
        return
      }
      for (let i = 0; i < 100; i++) {
        await workerSleep(3000)
        const st = await fetchH3IrStatusApi([episode.id])
        const s = st.data?.[episode.id]
        updateTask(taskId, { pollCount: i + 1 })
        if (s?.irProcessed) {
          completeTask(taskId, { ir: 'completed' })
          setIrBadgeMap((m) => ({ ...m, [episode.id]: { irProcessed: true } }))
          console.log('[pilot-step-12] IR优化完成:', episode.title)
          return
        }
        if (s?.error) {
          failTask(taskId, s.error)
          console.warn('[pilot-step-12] IR优化失败:', episode.title, s.error)
          return
        }
      }
      failTask(taskId, 'IR状态查询超时')
    } catch (e) {
      failTask(taskId, e instanceof Error ? e.message : String(e))
    }
  }

  /** 确认生成/重新生成共用：现场装配提交计划直接提交（不再要求先预览） */
  const handleGenerate = async (directPlan?: VideoSubmitPlan) => {
    if (!ep) return
    // 在途去重守卫（PC/手机多端共享同一任务 store，双端同点会产生重复提交）：
    // 该片段已有 running/polling 的视频任务则拒绝
    const inflight = useTaskStore
      .getState()
      .tasks.find(
        (t) =>
          t.type === 'episode-video' &&
          (t.metadata as { episodeId?: string } | undefined)?.episodeId === ep.id &&
          (t.status === 'running' || t.status === 'polling'),
      )
    if (inflight) {
      message.warning(`该片段已有生成任务进行中（${inflight.name}），请勿重复提交`)
      console.warn('[pilot-step-12] 在途任务拦截重复提交:', ep.id)
      return
    }
    // 衍生片段前置守卫（幂等截尾帧，上一视频重出来源变了自动重截）
    const freshEp = usePilotStore.getState().episodes.find((e) => e.id === ep.id) ?? ep
    if (!(await guardDerivativeBeforeGenerate(freshEp))) return
    // prepare 可能刚往 store 注入 firstFrame 字段，闭包 ep 已过期——装配前重读最新片段
    const latestEp = usePilotStore.getState().episodes.find((e) => e.id === ep.id) ?? ep
    const plan = directPlan ?? buildPlanFor(latestEp)
    // Seedance 自动合规送审（2026-11-27，零人工干预）：requires_compliance 模型在提交前
    // 把装配结果参考图程序化送审入库（审的图 = 提交的图），替换为 asset:// 后再提交；
    // 任一图送审失败即中止该片段生成并提示（不弹人工 dialog）。
    // 送审结果持久化 image_asset.data.seedance，会话级缓存免重审。
    let submitPlan = plan
    if (isPilotComplianceRequired(models.video, plan.body.model)) {
      try {
        submitPlan = await ensurePilotEpisodeCompliance({
          projectId: projectId!,
          plan,
          provider: models.video.find((x) => x.id === plan.body.model)?.provider,
          characters,
          scenes,
          props,
          episodes,
        })
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e)
        message.error(`合规送审失败，已中止生成：${msg}`)
        console.warn('[pilot-step-12] 合规送审失败:', ep.id, msg)
        return
      }
    }
    // IR 预热门控（契约 §9 提交前步骤4）：仅 supports.context_ir 模型，失败不阻断；
    // 登记任务面板条目并轮询状态（cached/skipped 即完成，processing 轮询至 irProcessed/error）
    const m = models.video.find((x) => x.id === submitPlan.body.model)
    if (m?.supports?.context_ir) {
      // ⚠️ 必须 **await**（2026-11-15 修正）：此前是 `void trackIrTask(...)`（不等待），
      // 视频提交与 IR 预热并发 ⇒ IR 还没算完就提交 ⇒ adapter 在提交内**串行同步跑 IR**，
      // 每段阻塞 2-3 分钟（11-14 文档描述的退化形态，且缓存判定形同虚设）。
      // 现在先等 IR 完成再提交：命中缓存则零成本直接返回（后端权威判定）。
      // 失败不阻断（trackIrTask 内部 catch 并 failTask），降级仍由 adapter 兜底。
      await trackIrTask(ep, {
        videoPrompt: submitPlan.body.videoPrompt,
        model: submitPlan.body.model,
        duration: submitPlan.body.duration,
        ratio: submitPlan.body.ratio,
        firstFrameUrl: submitPlan.body.firstFrameUrl,
        referenceImageUrls: submitPlan.body.referenceImageUrls,
        referenceAudioUrls: submitPlan.body.referenceAudios,
      }, { source: 'prewarm' })
    }
    setPhase('generating')
    console.log('[pilot-step-12] 确认生成, 片段:', ep.id, 'mode:', submitPlan.mode)
    try {
      const data = await runVideoTask<GenerateEpisodeVideoData>({
        episodeId: ep.id,
        episodeIndex: index,
        // 条目名/模型/分辨率与 PC 同口径（面板上两端条目长得一样）
        name: `生成视频: ${ep.title || '片段'}`,
        modelVariant: submitPlan.body.model,
        resolution: submitPlan.body.resolution,
        submit: () =>
          submitPlan.mode === 'video-with-references'
            ? generateEpisodeVideoWithReferencesApi(ep.id, submitPlan.body as GenerateEpisodeVideoWithReferencesBody)
            : generateEpisodeVideoApi(ep.id, submitPlan.body as GenerateEpisodeVideoBody),
        extraQuery: {
          modelId: submitPlan.body.model,
          projectId: projectId ?? undefined,
          episodeNumber: currentEpisodeNumber,
          episodeIndex: index,
          resolution: submitPlan.body.resolution,
        },
      })
      if (!data.videoUrl) throw new Error('任务完成但未返回视频地址')
      patchEpisode(index, { generatedVideoUrl: data.videoUrl })
      setPhase('done')
      message.success(`片段「${ep.title}」视频生成完成`)
      console.log('[pilot-step-12] 片段视频生成完成:', ep.title, data.videoUrl)
    } catch (e) {
      message.error(`视频生成失败：${e instanceof Error ? e.message : String(e)}`)
      // 预览仍然有效，回到 preview 阶段允许重试
      setPhase('idle')
    }
  }

  if (episodes.length === 0) {
    return (
      <div>
        <Typography.Title level={5}>步骤 12 · 视频生成</Typography.Title>
        <Empty description="暂无片段，请先完成片段分解">
          <Button type="primary" onClick={() => gotoStep(currentStep - 1)}>返回片段分解</Button>
        </Empty>
      </div>
    )
  }

  return (
    <div>
      <Typography.Title level={5}>
        步骤 12 · 视频生成（第 {index + 1} / {episodes.length} 个片段）
      </Typography.Title>

      {/* 全局视频设置：模型+分辨率一次选择，自动同步到全部片段（全片段同模型同分辨率） */}
      <Card size="small" style={{ marginBottom: 12 }}>
        <Space wrap style={{ width: '100%', rowGap: 6 }}>
          <ModelSelect
            kind="video"
            value={videoModel || ep?.model || ''}
            onChange={(id) => {
              setOption('videoModel', id)
              syncAllEpisodes({ model: id })
            }}
            disabled={phase === 'generating'}
          />
          <Select
            className="pilot-jump-select"
            style={{ minWidth: 120 }}
            value={globalResolution}
            onChange={(v) => syncAllEpisodes({ videoResolution: v })}
            disabled={phase === 'generating'}
            options={resolutionOptions}
          />
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            模型与分辨率对本集全部片段生效（context_ir 模型生成时自动执行 IR 优化，进度见任务中心）
          </Typography.Text>
        </Space>
      </Card>

      {ep && (
        <Card
          title={ep.title}
          extra={
            /* 参考图数量 / IR 优化标识 / 状态标签各占一行（2026-11-07 用户要求「参考图和 ir 信息单独一行」）：
               原先三者同处一个横向 Space，窄屏（手机端卡片 extra 宽度受限）挤成一片、
               文字互相挤压；现改为纵向排列，每项独占一行、互不干扰。 */
            <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-end', gap: 4 }}>
              {/* 参考图数量：显示实际张数（未超限=绿色 ✔️；超限=橙色 ⚠️ 警告）。
                  计数未知（装配失败，如数据未加载）→ 不显示，避免误报。
                  H3 节点 ref_images 硬上限 9，超出会挤掉参考图 → 角色/场景与 <Picture N>
                  绑定错位（2026-11-06 实证 base=9 时尾帧被整张挤掉）。 */}
              {refImageCount !== null && (
                <Tooltip
                  title={
                    refImageOverflow
                      ? `当前片段有 ${refImageCount} 张参考图，超出模型上限 ${refImageLimit} 张；提交时超出部分会被丢弃，可能导致角色/场景与参考图绑定错位。请减少参考图或拆分镜头。`
                      : `当前片段有 ${refImageCount} 张参考图（模型上限 ${refImageLimit} 张）`
                  }
                >
                  <Tag
                    color={refImageOverflow ? 'warning' : 'success'}
                    style={{ whiteSpace: 'nowrap', marginInlineEnd: 0 }}
                  >
                    {refImageOverflow
                      ? `⚠️ 参考图 ${refImageCount} 张超上限 ${refImageLimit}`
                      : `✔️ 参考图 ${refImageCount} 张`}
                  </Tag>
                </Tooltip>
              )}
              {/* MiniMax H3 IR 优化标识（PC 版同款口径）：可点击——未优化=优化，已优化=重新优化 */}
              {isH3IrModel && ep && (
                <Button
                  size="small"
                  type="text"
                  loading={!!irBusy[ep.id]}
                  onClick={() => (irBadge?.irProcessed ? setIrDialogEp(ep) : handleIrClick(ep, false))}
                  style={{ fontSize: 10, padding: '0 4px', height: 'auto' }}
                >
                  {irBadge?.irProcessed ? (
                    <span style={{ color: '#52c41a', whiteSpace: 'nowrap' }}>✅ {irBadge.backend || 'official'}（查看）</span>
                  ) : (
                    <span style={{ color: '#faad14', whiteSpace: 'nowrap' }}>⚠️ 未优化（点击优化）</span>
                  )}
                </Button>
              )}
              <Tag color={phase === 'done' ? 'green' : phase === 'generating' ? 'processing' : 'default'} style={{ marginInlineEnd: 0 }}>
                {phase === 'done' ? '已生成' : phase === 'generating' ? '生成中' : '待生成'}
              </Tag>
            </div>
          }
        >
          <Typography.Paragraph type="secondary">{ep.description}</Typography.Paragraph>

          {/* 片段衔接（PC 版同款）：第 1 个片段无上一片段可承接不显示；
              首帧参考=上一视频尾帧作图1首帧参照（默认）；参考视频=上一视频作视频延长接续 */}
          {canDerive && (
            <div style={{ marginBottom: 12 }}>
              <Space wrap size={8}>
                <Radio.Group
                  size="small"
                  optionType="button"
                  buttonStyle="solid"
                  value={derivativeRefMode}
                  onChange={(e) => handleDerivativeRefModeChange(e.target.value as 'video' | 'first_frame')}
                  disabled={phase === 'generating'}
                >
                  <Radio.Button value="first_frame">首帧参考</Radio.Button>
                  <Radio.Button value="video">参考视频</Radio.Button>
                </Radio.Group>
                <Tooltip title="开启后：生成视频时自动以上一片段视频的尾帧作为本片段首帧参照，实现画面无缝衔接。上一片段必须先生成视频。">
                  <Space size={4}>
                    <Switch
                      size="small"
                      checked={!!ep.isDerivative}
                      onChange={handleDerivativeToggle}
                      disabled={phase === 'generating'}
                    />
                    <Typography.Text type={ep.isDerivative ? undefined : 'secondary'} style={{ fontSize: 12 }}>
                      衍生片段
                    </Typography.Text>
                  </Space>
                </Tooltip>
                <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                  {derivativeRefMode === 'video'
                    ? '开启后生成视频时自动承接上一片段视频，画面无缝衔接'
                    : '开启后以 上一片段视频的尾帧 作为本片段首帧参照'}
                </Typography.Text>
              </Space>
              {/* 参考预览：参考视频显示上一片段视频；首帧参考显示上一视频尾帧图；上一视频未生成给提示
                  布局（2026-11-07 修）：媒体与说明文字【上下两行】——此前同一行（Space 默认横排）时
                  竖图（9:16，240 宽≈427 高）把整行撑到 400+ px，文字被挤成窄条换行十几行，
                  页面被拉得很长；现改为媒体单独一行（限高 180px）+ 说明文字整宽另起一行。 */}
              {ep.isDerivative && (
                <div style={{ marginTop: 8 }}>
                  {preparingDerivative ? (
                    <Typography.Text type="secondary">正在截取上一视频尾帧…</Typography.Text>
                  ) : !prevVideoUrl ? (
                    <Typography.Text type="warning">上一个视频还未生成</Typography.Text>
                  ) : derivativeRefMode === 'video' ? (
                    <div>
                      <video
                        src={prevVideoUrl}
                        controls
                        style={{
                          maxWidth: 240,
                          maxHeight: 180,
                          width: 'auto',
                          height: 'auto',
                          borderRadius: 8,
                          display: 'block',
                          background: '#000',
                        }}
                      />
                      <Typography.Text type="secondary" style={{ fontSize: 12, display: 'block', marginTop: 6 }}>
                        上一片段视频将作为「视频1」提交，模型从上一视频结尾无缝接续生成
                      </Typography.Text>
                    </div>
                  ) : ep.firstFrameImageUrl ? (
                    <div>
                      <img
                        src={ep.firstFrameImageUrl}
                        alt="上一片段视频尾帧"
                        style={{
                          maxWidth: 240,
                          maxHeight: 180,
                          width: 'auto',
                          height: 'auto',
                          borderRadius: 8,
                          display: 'block',
                        }}
                      />
                      <Typography.Text type="secondary" style={{ fontSize: 12, display: 'block', marginTop: 6 }}>
                        上一视频尾帧将作为本片段首帧参照图（上一视频重新生成后自动重截）
                      </Typography.Text>
                    </div>
                  ) : (
                    <Typography.Text type="secondary">尾帧尚未截取，生成视频前将自动截取</Typography.Text>
                  )}
                </div>
              )}
            </div>
          )}

          <div style={{ marginBottom: 12 }}>
            <Typography.Text strong>视频提示词（可编辑，引用标记以图片 pill 展示）</Typography.Text>
            {/* 复用 creator VisualPromptEditor（pilot 模板标记先归一化为其原生形态）；
                编辑产出仍为标准标记文本，落库/提交语义不变 */}
            <VisualPromptEditor
              value={normalizePromptMarkers(ep.videoPrompt ?? '')}
              onChange={(v) => patchEpisode(index, { videoPrompt: v })}
              characters={characters}
              scenes={scenes}
              minRows={6}
              maxRows={12}
            />
          </div>

          <Space wrap>
            {phase !== 'done' && ep.generatedVideoUrl && (
              // 已生成视频的重新生成进行中（phase 已切 generating，原 done 块不渲染）
              <Button loading disabled>重新生成中…</Button>
            )}
            {phase !== 'done' && !ep.generatedVideoUrl && (
              <Button
                type="primary"
                loading={phase === 'generating'}
                disabled={phase === 'generating'}
                onClick={() => handleGenerate()}
              >
                确认生成
              </Button>
            )}
            {phase === 'done' && ep.generatedVideoUrl && (
              <Button
                icon={<GitBranch size={14} />}
                loading={deriving}
                disabled={deriving}
                onClick={handleDerive}
              >
                片段衍生
              </Button>
            )}
            {phase === 'done' && (
              <Button
                loading={regenerating}
                disabled={regenerating}
                onClick={async () => {
                  // 重新生成：现场装配提交计划直接提交，无需先预览
                  try {
                    setRegenerating(true)
                    await handleGenerate(buildPlan())
                  } catch (e) {
                    message.error(e instanceof Error ? e.message : '装配提交计划失败')
                  } finally {
                    setRegenerating(false)
                  }
                }}
              >
                重新生成
              </Button>
            )}
          </Space>

          {/* 已生成的视频常显（含载入的存量） */}
          {ep.generatedVideoUrl && (
            <div style={{ marginTop: 16 }}>
              <video src={ep.generatedVideoUrl} controls width={240} style={{ borderRadius: 8 }} />
            </div>
          )}
        </Card>
      )}

      {/* 「合并预览 / 合成整集」已移出本步（2026-11-07 用户要求）：
          步骤12 只负责逐片段生成视频；连看与真实拼接统一到步骤13「合并预览」。 */}

      {/* IR 优化详情弹窗（已优化标识点击查看；重新优化在弹窗内触发） */}
      <IrDetailDialog
        open={!!irDialogEp}
        episodeId={irDialogEp?.id ?? ''}
        episodeTitle={irDialogEp?.title}
        onClose={() => setIrDialogEp(null)}
        onReoptimize={() => {
          if (irDialogEp) void handleIrClick(irDialogEp, true)
        }}
      />

      {/* 底部导航：上一步（步骤级）/ 上一个片段（片段级）/ 下一步（下一个片段）；最后一段后进入步骤13 合并预览 */}
      <Space style={{ marginTop: 16 }}>
        <Button onClick={() => gotoStep(currentStep - 1)}>上一步</Button>
        {/* 片段级回退：进入下一个片段后仍可回看上一个片段（第 1 个片段无上一片段不显示） */}
        {index > 0 && (
          <Tooltip title={`回到片段「${episodes[index - 1]?.title ?? `第 ${index} 段`}」`}>
            <Button onClick={gotoPrev}>上一个片段</Button>
          </Tooltip>
        )}
        {index < episodes.length - 1 && (
          <Button type="primary" onClick={gotoNext}>下一步（下一个片段）</Button>
        )}
        {index >= episodes.length - 1 && (
          <Button
            type="primary"
            onClick={() => {
              markStepDone(12)
              gotoStep(13)
            }}
          >
            下一步：合并预览
          </Button>
        )}
      </Space>

    </div>
  )
}
