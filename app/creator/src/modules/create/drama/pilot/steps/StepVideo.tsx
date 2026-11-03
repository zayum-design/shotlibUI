import { useEffect, useState } from 'react'
import { Alert, Button, Card, Empty, message, Select, Space, Tag, Typography } from 'antd'
import type { Episode } from '@/modules/create/drama/pilot/contracts/types'
import { usePilotStore } from '@/modules/create/drama/pilot/persistence/projectStore'
import { runTask, runVideoTask, addTask, updateTask, useTaskStore } from '@/modules/create/drama/pilot/tasks/taskStore'
import { workerSleep } from '@/shared/utils/workerTimer'
import {
  composeEpisodeVideosApi,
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
import { VisualPromptEditor } from '@/shared/components/ui/VisualPromptEditor'
import IrDetailDialog from '@/modules/create/drama/pilot/components/IrDetailDialog'
import { normalizePromptMarkers } from './pilotPromptUtils'
import ModelSelect from './ModelSelect'

type Phase = 'idle' | 'generating' | 'done'

/**
 * 步骤12：逐片段视频生成 + 整集合成（M5）
 *
 * 流程（逐片段循环）：
 *  1. 「确认生成」（无需预览）→ 现场 buildPlan 装配参考+决策 → IR 预热门控（supports.context_ir
 *     模型，失败不阻断）→ runVideoTask 两阶段轮询 → videoUrl 写回 episodes[index].generatedVideoUrl。
 *  2. 已生成片段显示「重新生成」（同 buildPlan 直接提交）；「下一步」推进片段下标；最后合成整集。
 * 确认门：整集合成成功 → composedVideoUrl 落库 saveEpisodeData → markStepDone(12)。
 */
export default function StepVideo() {
  const {
    currentStep, gotoStep, markStepDone,
    projectId, characters, scenes, props, episodes,
    episodeMaxDuration, aspectRatio, subStyleHint, artStylePromptHint, models, videoModel,
    currentEpisodeNumber,
    setOption, saveEpisodeData, saveProjectData,
  } = usePilotStore()

  /** 当前片段下标 */
  const [index, setIndex] = useState(0)
  /** 当前片段所处阶段 */
  const [phase, setPhase] = useState<Phase>('idle')
  /** 预览文档（preview=true 响应） */
  const [composing, setComposing] = useState(false)
  /** 重新生成中（done 态下触发，独立于 phase，保证按钮 loading 不消失） */
  const [regenerating, setRegenerating] = useState(false)

  const ep = episodes[index]
  const allGenerated = episodes.length > 0 && episodes.every((e) => !!e.generatedVideoUrl)

  // 切换片段：已有生成视频的直接置 done（视频常显），否则回到待预览
  useEffect(() => {
    setPhase(ep?.generatedVideoUrl ? 'done' : 'idle')
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [index, ep?.id])
  const composedVideoUrl = usePilotStore((s) => s.composedVideoUrl)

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

  /** 全局分辨率（顶部一次选择）：取全片段同步值，缺省 480p */
  const globalResolution = episodes[0]?.videoResolution || '480p'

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

  /** 当前片段是否 H3 IR 模型（PC 口径：model 含 'minimax-h3'） */
  const isH3IrModel = (ep?.model || videoModel || '').includes('minimax-h3')
  const irBadge = ep ? irBadgeMap[ep.id] : undefined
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
      }, { reprocess })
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

  /** 按指定片段装配提交计划（buildPlan 与手动 IR 优化共用） */
  const buildPlanFor = (target: Episode | undefined) => {
    if (!target || !projectId) throw new Error('缺少片段或项目')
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
        styleHints: [subStyleHint, artStylePromptHint],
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
    })
  }

  /**
   * H3 Context-IR 服务追踪（PC 版同款）：任务面板登记「IR提示词优化」条目，
   * 预热→cached/skipped 立即完成；processing 3s 轮询 /minimaxh3-ir/status 至
   * irProcessed（完成）/error（失败）；失败不阻断视频生成主流程。
   */
  const trackIrTask = async (episode: Episode, body: Parameters<typeof preprocessH3IrApi>[1], opts?: { reprocess?: boolean }) => {
    const taskId = addTask({
      type: 'episode-ir',
      name: `IR提示词优化 · ${episode.title}`,
      status: 'polling',
      metadata: { episodeId: episode.id },
    })
    try {
      const pre = await preprocessH3IrApi(episode.id, { ...body, reprocess: opts?.reprocess })
      const status = pre.data?.status
      if (status === 'cached' || status === 'skipped') {
        updateTask(taskId, { status: 'completed', metadata: { episodeId: episode.id, stage: status === 'cached' ? '命中缓存' : '已跳过' } })
        console.log('[pilot-step-12] IR预热即时完成:', episode.title, status)
        return
      }
      for (let i = 0; i < 100; i++) {
        await workerSleep(3000)
        const st = await fetchH3IrStatusApi([episode.id])
        const s = st.data?.[episode.id]
        updateTask(taskId, { pollCount: i + 1 })
        if (s?.irProcessed) {
          updateTask(taskId, { status: 'completed', metadata: { episodeId: episode.id, stage: 'IR已优化' } })
          setIrBadgeMap((m) => ({ ...m, [episode.id]: { irProcessed: true } }))
          console.log('[pilot-step-12] IR优化完成:', episode.title)
          return
        }
        if (s?.error) {
          updateTask(taskId, { status: 'failed', error: s.error, metadata: { episodeId: episode.id } })
          console.warn('[pilot-step-12] IR优化失败:', episode.title, s.error)
          return
        }
      }
      updateTask(taskId, { status: 'failed', error: 'IR状态查询超时', metadata: { episodeId: episode.id } })
    } catch (e) {
      updateTask(taskId, { status: 'failed', error: e instanceof Error ? e.message : String(e), metadata: { episodeId: episode.id } })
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
    const plan = directPlan ?? buildPlan()
    // IR 预热门控（契约 §9 提交前步骤4）：仅 supports.context_ir 模型，失败不阻断；
    // 登记任务面板条目并轮询状态（cached/skipped 即完成，processing 轮询至 irProcessed/error）
    const m = models.video.find((x) => x.id === plan.body.model)
    if (m?.supports?.context_ir) {
      void trackIrTask(ep, {
        videoPrompt: plan.body.videoPrompt,
        model: plan.body.model,
        duration: plan.body.duration,
        ratio: plan.body.ratio,
        firstFrameUrl: plan.body.firstFrameUrl,
        referenceImageUrls: plan.body.referenceImageUrls,
      })
    }
    setPhase('generating')
    console.log('[pilot-step-12] 确认生成, 片段:', ep.id, 'mode:', plan.mode)
    try {
      const data = await runVideoTask<GenerateEpisodeVideoData>({
        episodeId: ep.id,
        episodeIndex: index,
        name: `生成片段视频: ${ep.title}`,
        submit: () =>
          plan.mode === 'video-with-references'
            ? generateEpisodeVideoWithReferencesApi(ep.id, plan.body as GenerateEpisodeVideoWithReferencesBody)
            : generateEpisodeVideoApi(ep.id, plan.body as GenerateEpisodeVideoBody),
        extraQuery: {
          modelId: plan.body.model,
          projectId: projectId ?? undefined,
          episodeNumber: currentEpisodeNumber,
          episodeIndex: index,
          resolution: plan.body.resolution,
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

  /** 合成整集：全部片段有 generatedVideoUrl 后可点（契约 §9 合成） */
  const handleCompose = async () => {
    if (!projectId) return
    setComposing(true)
    try {
      const data = await runTask<{ videoUrl: string }>({
        type: 'compose',
        name: '合成整集视频',
        submit: () => {
          // 提交时取最新 store 状态（防闭包滞后）
          const eps = usePilotStore.getState().episodes
          return composeEpisodeVideosApi({
            segments: eps.filter((e) => e.generatedVideoUrl).map((e) => ({ videoUrl: e.generatedVideoUrl })),
            projectId,
          })
        },
      })
      setOption('composedVideoUrl', data.videoUrl)
      // composedVideoUrl 落分集数据 + 视频模型选择落项目数据（步骤12无「下一步」，在此一并保存）
      await saveEpisodeData()
      await saveProjectData()
      message.success('整集视频合成完成')
      markStepDone(12)
      console.log('[pilot-step-12] 整集合成完成:', data.videoUrl)
    } catch (e) {
      message.error(`合成失败：${e instanceof Error ? e.message : String(e)}`)
    } finally {
      setComposing(false)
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
            options={[
              { value: '480p', label: '480p' },
              { value: '720p', label: '720p' },
              { value: '1080p', label: '1080p' },
            ]}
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
            <Space size={8}>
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
              <Tag color={phase === 'done' ? 'green' : phase === 'generating' ? 'processing' : 'default'}>
                {phase === 'done' ? '已生成' : phase === 'generating' ? '生成中' : '待生成'}
              </Tag>
            </Space>
          }
        >
          <Typography.Paragraph type="secondary">{ep.description}</Typography.Paragraph>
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

      {allGenerated && (
        <Card title="整集合成" style={{ marginTop: 16 }}>
          <Space direction="vertical" style={{ width: '100%' }}>
            {!composedVideoUrl && (
              <Alert type="info" showIcon message={`${episodes.length} 个片段均已生成，可合成整集视频`} />
            )}
            <Button type="primary" loading={composing} onClick={handleCompose} disabled={!!composedVideoUrl}>
              合成整集
            </Button>
            {composedVideoUrl && (
              <div>
                <video src={composedVideoUrl} controls width={320} style={{ borderRadius: 8 }} />
                <div><Typography.Text type="secondary">{composedVideoUrl}</Typography.Text></div>
              </div>
            )}
          </Space>
        </Card>
      )}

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

      {/* 底部导航：上一步 / 下一步（下一个片段） */}
      <Space style={{ marginTop: 16 }}>
        <Button onClick={() => gotoStep(currentStep - 1)}>上一步</Button>
        {index < episodes.length - 1 && (
          <Button type="primary" onClick={gotoNext}>下一步（下一个片段）</Button>
        )}
      </Space>

    </div>
  )
}
