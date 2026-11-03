import { useEffect, useState } from 'react'
import { Alert, Button, Card, Empty, Input, message, Space, Tag, Typography } from 'antd'
import type { Episode } from '@/contracts/types'
import { usePilotStore } from '@/persistence/projectStore'
import { runTask, runVideoTask } from '@/tasks/taskStore'
import {
  composeEpisodeVideosApi,
  generateEpisodeVideoApi,
  generateEpisodeVideoWithReferencesApi,
  preprocessH3IrApi,
} from '@/api/episodeApi'
import type { GenerateEpisodeVideoData, GenerateEpisodeVideoBody, GenerateEpisodeVideoWithReferencesBody } from '@/api/episodeApi'
import { buildUniversalReference } from '@/contracts/videoAssembly'
import { planVideoSubmit } from '@/video/submitVideo'
import type { VideoSubmitPlan } from '@/video/submitVideo'
import PreviewDocModal from './PreviewDocModal'
import PromptDisplay from './PromptDisplay'
import ModelSelect from './ModelSelect'
import type { PreviewDoc } from './PreviewDocModal'

type Phase = 'idle' | 'preview' | 'generating' | 'done'

/**
 * 步骤12：逐片段视频生成 + 整集合成（M5）
 *
 * 流程（逐片段循环）：
 *  1. 「预览请求」→ 参考装配 buildUniversalReference + 提交决策 planVideoSubmit，
 *     带 preview:true 发给后端拿真实请求文档（PreviewDocModal 展示，未执行未扣费）。
 *  2. 「确认生成」（需先预览过）→ IR 预热门控（supports.context_ir 模型，失败不阻断）
 *     → runVideoTask 两阶段轮询 → videoUrl 写回 episodes[index].generatedVideoUrl。
 *  3. 「确认，下一个」推进片段下标；最后一个完成后可「合成整集」。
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
  const [previewDoc, setPreviewDoc] = useState<PreviewDoc | null>(null)
  const [previewOpen, setPreviewOpen] = useState(false)
  /** 最近一次预览的提交计划（确认生成/重新生成复用同一 body） */
  const [lastPlan, setLastPlan] = useState<VideoSubmitPlan | null>(null)
  const [composing, setComposing] = useState(false)
  /** 重新生成中（done 态下触发，独立于 phase，保证按钮 loading 不消失） */
  const [regenerating, setRegenerating] = useState(false)

  const ep = episodes[index]
  const allGenerated = episodes.length > 0 && episodes.every((e) => !!e.generatedVideoUrl)

  // 切换片段：已有生成视频的直接置 done（视频常显），否则回到待预览
  useEffect(() => {
    setPhase(ep?.generatedVideoUrl ? 'done' : 'idle')
    setLastPlan(null)
    setPreviewOpen(false)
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
    setLastPlan(null)
    setPreviewOpen(false)
  }

  /** 装配参考 + 提交决策（预览/生成/重新生成共用的提交计划） */
  const buildPlan = () => {
    if (!ep || !projectId) throw new Error('缺少片段或项目')
    // 参考装配（契约 §9 提交前步骤1-2）：优先级组装 referenceImageUrls + prompt 加工链
    const asm = buildUniversalReference(
      {
        episode: ep,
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
    return planVideoSubmit(ep.id, asm, {
      models: models.video,
      episodeNumber: currentEpisodeNumber,
      episodeIndex: index,
      projectId,
      episodeModel: ep.model || models.video[0]?.id || '',
      resolution: ep.videoResolution || '480p',
      duration: ep.videoDuration,
    })
  }

  /** 预览请求：装配参考 + 决策端点，preview:true 获取真实请求文档 */
  const handlePreview = async () => {
    if (!ep || !projectId) return
    console.log('[pilot-step-12] 预览请求, 片段:', ep.id, ep.title)
    try {
      const plan = buildPlan()
      setLastPlan(plan)
      const body = { ...plan.body, preview: true }
      const res =
        plan.mode === 'video-with-references'
          ? await generateEpisodeVideoWithReferencesApi(ep.id, body as GenerateEpisodeVideoWithReferencesBody)
          : await generateEpisodeVideoApi(ep.id, body as GenerateEpisodeVideoBody)
      if (!res.success) throw new Error(res.error || res.message || '预览请求失败')
      const raw = res.data as { preview?: PreviewDoc } & PreviewDoc
      // 预览文档：优先取 data.preview，缺省把响应整体作为远端文档展示
      setPreviewDoc(raw?.preview ?? { remote: raw as PreviewDoc['remote'] })
      setPreviewOpen(true)
      setPhase('preview')
      console.log('[pilot-step-12] 预览文档已返回, mode:', plan.mode, 'endpoint:', plan.endpoint)
    } catch (e) {
      message.error(`预览请求失败：${e instanceof Error ? e.message : String(e)}`)
    }
  }

  /** 确认生成（先预览过才可提交）；传 plan 时跳过预览直接提交（重新生成用） */
  const handleGenerate = async (directPlan?: VideoSubmitPlan) => {
    if (!ep) return
    const plan = directPlan ?? lastPlan
    if (!plan) {
      message.warning('请先预览请求')
      return
    }
    // IR 预热门控（契约 §9 提交前步骤4）：仅 supports.context_ir 模型，失败不阻断
    const m = models.video.find((x) => x.id === plan.body.model)
    if (m?.supports?.context_ir) {
      preprocessH3IrApi(ep.id, {
        videoPrompt: plan.body.videoPrompt,
        model: plan.body.model,
        duration: plan.body.duration,
        ratio: plan.body.ratio,
        firstFrameUrl: plan.body.firstFrameUrl,
        referenceImageUrls: plan.body.referenceImageUrls,
      }).catch((e) => console.warn('IR预热失败(不阻断)', e))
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
      setPhase(lastPlan ? 'preview' : 'idle')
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

      {ep && (
        <Card
          title={ep.title}
          extra={<Tag color={phase === 'done' ? 'green' : phase === 'generating' ? 'processing' : 'default'}>
            {phase === 'done' ? '已生成' : phase === 'generating' ? '生成中' : phase === 'preview' ? '已预览' : '待预览'}
          </Tag>}
        >
          <Typography.Paragraph type="secondary">{ep.description}</Typography.Paragraph>
          <div style={{ marginBottom: 12 }}>
            <Typography.Text strong>视频提示词（可编辑）</Typography.Text>
            <Input.TextArea
              value={ep.videoPrompt}
              rows={6}
              style={{ marginTop: 6, fontFamily: 'monospace' }}
              onChange={(e) => patchEpisode(index, { videoPrompt: e.target.value })}
            />
            {/* 参照 creator VisualPromptEditor 展示形态：引用标记渲染成 图片+名字 pill */}
            {!!ep.videoPrompt && (
              <div style={{ marginTop: 8, padding: 12, background: '#fafafa', borderRadius: 8 }}>
                <PromptDisplay prompt={ep.videoPrompt} />
              </div>
            )}
          </div>

          <Space wrap>
            <ModelSelect
              kind="video"
              value={ep.model || videoModel}
              onChange={(id) => patchEpisode(index, { model: id })}
              disabled={phase === 'generating'}
            />
            {phase !== 'done' && ep.generatedVideoUrl && (
              // 已生成视频的重新生成进行中（phase 已切 generating，原 done 块不渲染）
              <Button loading disabled>重新生成中…</Button>
            )}
            {phase !== 'done' && !ep.generatedVideoUrl && (
              <>
                <Button onClick={handlePreview} disabled={phase === 'generating'}>预览请求</Button>
                <Button
                  type="primary"
                  loading={phase === 'generating'}
                  disabled={!lastPlan || phase === 'generating'}
                  onClick={() => handleGenerate()}
                >
                  确认生成
                </Button>
              </>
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

      {/* 底部导航：上一步 / 下一步（下一个片段） */}
      <Space style={{ marginTop: 16 }}>
        <Button onClick={() => gotoStep(currentStep - 1)}>上一步</Button>
        {index < episodes.length - 1 && (
          <Button type="primary" onClick={gotoNext}>下一步（下一个片段）</Button>
        )}
      </Space>

      <PreviewDocModal
        open={previewOpen}
        title={`片段视频 · ${ep?.title ?? ''}`}
        doc={previewDoc}
        onCancel={() => setPreviewOpen(false)}
      />
    </div>
  )
}
