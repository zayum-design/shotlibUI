import { useEffect, useState } from 'react'
import { Alert, Button, Card, Image, Input, Select, Space, Tag, Typography, message } from 'antd'
import { usePilotStore } from '@/persistence/projectStore'
import { runTask } from '@/tasks/taskStore'
import { generateImageApi } from '@/api/imageApi'
import type { GenerateImageBody, GenerateImageData } from '@/api/imageApi'
import { buildSceneFullPrompt } from '@/contracts/prompts'
import type { Scene } from '@/contracts/types'
import PreviewDocModal from './PreviewDocModal'
import type { PreviewDoc } from './PreviewDocModal'
import ModelSelect from './ModelSelect'

/** 阶段：生成前（可编辑提示词/预览/确认生成）| 已生成待确认（确认此结果/重新生成） */
type Phase = 'before' | 'generated'

/** 步骤7：逐场景确认生成（每次 4 张候选，支持单张重生成） */
export default function StepScenes() {
  const {
    projectId,
    scenes,
    era,
    artStylePromptHint,
    imageModel,
    currentStep,
    setOption,
    gotoStep,
    nextStep,
    saveAssets,
  } = usePilotStore()

  const [index, setIndex] = useState(0)
  const [phase, setPhase] = useState<Phase>('before')
  const [prompt, setPrompt] = useState('')
  const [generating, setGenerating] = useState(false)
  const [regeneratingIndex, setRegeneratingIndex] = useState<number | null>(null)
  const [saving, setSaving] = useState(false)
  const [previewOpen, setPreviewOpen] = useState(false)
  const [previewDoc, setPreviewDoc] = useState<PreviewDoc | null>(null)

  const scene: Scene | undefined = scenes[index]
  const withImagesCount = scenes.filter((sc) => (sc.imageUrls?.length ?? 0) > 0).length

  // 切换场景或图片回填（hydrate 异步）时重置本地编辑态
  // 依赖必须含 imageUrls 长度：assetId-only 场景挂载时 imageUrls 为空，resolve 回填后
  // scene.id 不变，缺此依赖 phase 会永远卡在 'before' 导致图片不显示（道具直存 URL 才没踩到）
  useEffect(() => {
    setPrompt(scene ? buildSceneFullPrompt(scene, artStylePromptHint) : '')
    setPhase(scene?.imageUrls?.length ? 'generated' : 'before')
  }, [index, scene?.id, scene?.imageUrls?.length]) // eslint-disable-line react-hooks/exhaustive-deps

  /** 更新 store 中第 index 个场景（数组整体替换，符合 setOption 约定） */
  const patchScene = (patch: Partial<Scene>) => {
    const next = scenes.slice()
    if (!next[index]) return
    next[index] = { ...next[index], ...patch }
    setOption('scenes', next)
  }

  const guard = (): Scene | null => {
    if (!projectId) {
      message.warning('请先完成项目创建')
      return null
    }
    if (!scene) return null
    return scene
  }

  const buildBody = (overrides: Partial<GenerateImageBody> = {}): GenerateImageBody => ({
    prompt,
    model: imageModel,
    numImages: 4,
    // 与 creator 对齐：场景 globalPrompt 用 sceneStylePrompt（纯色调/光影/质感，禁人物）
    globalPrompt: era?.sceneStylePrompt || undefined,
    promptType: 'scene',
    assetType: 'scene_image',
    episodeNumber: 0,
    projectType: 'drama',
    projectId: projectId ?? undefined,
    async: true,
    ...overrides,
  })

  /** 提示词预览请求（preview=true，data.preview 为预览文档） */
  const handlePreview = async () => {
    const sc = guard()
    if (!sc) return
    setGenerating(true)
    try {
      const body = buildBody({ preview: true })
      const res = await generateImageApi(body)
      if (!res.success) throw new Error(res.error || res.message || '预览失败')
      setPreviewDoc(((res.data as unknown as Record<string, unknown>)?.preview as PreviewDoc) ?? { local: { body } })
      setPreviewOpen(true)
      console.log('[pilot-step-7] 预览请求:', sc.name)
    } catch (e) {
      console.error('[pilot-step-7] 预览失败:', e)
      message.error(e instanceof Error ? e.message : '预览请求失败')
    } finally {
      setGenerating(false)
    }
  }

  /** 确认生成 4 张候选图（async=true，经任务系统提交/轮询） */
  const handleGenerate = async () => {
    const sc = guard()
    if (!sc) return
    setGenerating(true)
    try {
      const data = await runTask<GenerateImageData>({
        type: 'scene-image',
        name: `场景图 · ${sc.name}`,
        submit: () => generateImageApi(buildBody()),
      })
      patchScene({ imageUrls: data.images, imageAssetIds: data.assetIds ?? [] })
      setPhase('generated')
      console.log('[pilot-step-7] 场景生成成功:', sc.name, data.images.length, '张')
    } catch (e) {
      console.error('[pilot-step-7] 场景生成失败:', e)
      message.error(e instanceof Error ? e.message : '生成失败')
    } finally {
      setGenerating(false)
    }
  }

  /** 单张重生成：以该张为参考图重出 1 张，原位替换 */
  const handleRegenerateOne = async (i: number) => {
    const sc = guard()
    if (!sc) return
    const currentUrl = sc.imageUrls?.[i]
    if (!currentUrl) return
    setRegeneratingIndex(i)
    try {
      const data = await runTask<GenerateImageData>({
        type: 'scene-image',
        name: `场景单张重生成 · ${sc.name} #${i + 1}`,
        submit: () => generateImageApi(buildBody({ numImages: 1, referenceImages: [currentUrl] })),
      })
      const newUrl = data.images[0]
      if (!newUrl) throw new Error('重生成未返回图片')
      const images = (sc.imageUrls ?? []).slice()
      images[i] = newUrl
      const assetIds = (sc.imageAssetIds ?? []).slice()
      assetIds[i] = data.assetIds?.[0] ?? assetIds[i]
      patchScene({ imageUrls: images, imageAssetIds: assetIds })
      console.log('[pilot-step-7] 单张重生成成功:', sc.name, `#${i + 1}`)
    } catch (e) {
      console.error('[pilot-step-7] 单张重生成失败:', e)
      message.error(e instanceof Error ? e.message : '重生成失败')
    } finally {
      setRegeneratingIndex(null)
    }
  }

  /** 确认当前场景 → 下一个；最后一个完成后保存进入下一步 */
  const handleConfirm = async () => {
    if (index < scenes.length - 1) {
      setIndex(index + 1)
      return
    }
    setSaving(true)
    try {
      console.log('[pilot-step-7] 全部场景确认完成，保存并继续')
      // 落库由 nextStep → persistForStep=saveAssets+saveProjectData 统一完成
      await nextStep()
    } catch (e) {
      console.error('[pilot-step-7] 保存失败:', e)
      message.error(e instanceof Error ? e.message : '保存失败')
    } finally {
      setSaving(false)
    }
  }

  /** 底部「下一步」：中间场景先落库再切换；最后一个场景保存并进入道具生成（步骤8） */
  const handleNext = async () => {
    setSaving(true)
    try {
      if (index < scenes.length - 1) {
        console.log('[pilot-step-7] 保存并进入下一个场景')
        await saveAssets()
        setIndex(index + 1)
      } else {
        console.log('[pilot-step-7] 最后一个场景，保存并进入道具生成')
        await nextStep()
      }
    } catch (e) {
      console.error('[pilot-step-7] 保存失败:', e)
      message.error(e instanceof Error ? e.message : '保存失败')
    } finally {
      setSaving(false)
    }
  }

  // ===== 空列表兜底：无场景时允许跳过本步骤 =====
  if (scenes.length === 0) {
    return (
      <Space direction="vertical" style={{ width: '100%' }} size={16}>
        <Alert type="info" message="剧本分解未产出场景，本步骤可跳过" />
        <Space>
          <Button onClick={() => gotoStep(currentStep - 1)}>上一步</Button>
          <Button
            type="primary"
            loading={saving}
            onClick={async () => {
              setSaving(true)
              try {
                // 落库由 nextStep → persistForStep=saveAssets+saveProjectData 统一完成
                await nextStep()
              } finally {
                setSaving(false)
              }
            }}
          >
            跳过并继续
          </Button>
        </Space>
      </Space>
    )
  }

  const images = scene?.imageUrls ?? []

  return (
    <Space direction="vertical" style={{ width: '100%' }} size={16}>
      {/* 顶部进度 + 跳转 */}
      <Card size="small">
        <Space split="·" wrap>
          <Typography.Text strong>
            第 {index + 1} / {scenes.length} 个场景
          </Typography.Text>
          <Select
            size="small"
            style={{ minWidth: 240 }}
            value={index}
            onChange={(i) => setIndex(i)}
            options={scenes.map((sc, i) => ({
              value: i,
              label: `${i + 1}. ${sc.name}${(sc.imageUrls?.length ?? 0) > 0 ? '（有图）' : '（无图）'}`,
            }))}
          />
          <Tag color={withImagesCount > 0 ? 'blue' : 'default'}>有图 {withImagesCount} / {scenes.length}</Tag>
          <Typography.Text strong>{scene?.name}</Typography.Text>
          {scene?.location && <Typography.Text type="secondary">地点：{scene.location}</Typography.Text>}
          {scene?.timeOfDay && <Typography.Text type="secondary">{scene.timeOfDay}</Typography.Text>}
          {scene?.weather && <Typography.Text type="secondary">{scene.weather}</Typography.Text>}
        </Space>
        {scene?.description && (
          <Typography.Paragraph type="secondary" style={{ marginTop: 8, marginBottom: 0 }}>
            {scene.description}
          </Typography.Paragraph>
        )}
      </Card>

      {/* 提示词展示（可编辑，编辑写回 scene.imagePrompt；生成时用拼接后的编辑值） */}
      <Card size="small" title="场景生成提示词（含画风与纯场景后缀，可编辑）">
        <Input.TextArea
          rows={5}
          value={prompt}
          disabled={phase === 'generated'}
          onChange={(e) => {
            setPrompt(e.target.value)
            patchScene({ imagePrompt: e.target.value })
          }}
          placeholder="场景生成提示词"
        />
      </Card>

      {/* 操作区 */}
      <Space wrap>
        <ModelSelect kind="image" value={imageModel} onChange={(id) => setOption('imageModel', id)} disabled={generating} />
        <Button onClick={handlePreview} loading={generating} disabled={phase === 'generated'}>
          预览请求
        </Button>
        <Button
          type="primary"
          loading={generating}
          disabled={phase === 'generated' || !prompt.trim()}
          onClick={handleGenerate}
        >
          确认生成
        </Button>
      </Space>

      {/* 已生成结果确认区（含单张重生成） */}
      {phase === 'generated' && (
        <Card size="small" title="生成结果（点击可放大，单张不满意可单独重生成）">
          <Space direction="vertical" size={12} style={{ width: '100%' }}>
            {/* 宽度固定 220、高度 auto（自然比例），换行排列；单张重生成按钮挂在对应图下 */}
            <Space wrap>
              {images.map((url, i) => (
                <div key={url + i} style={{ textAlign: 'center' }}>
                  <Image src={url} width={220} style={{ borderRadius: 8 }} />
                  <Button
                    size="small"
                    style={{ marginTop: 4 }}
                    loading={regeneratingIndex === i}
                    disabled={regeneratingIndex !== null}
                    onClick={() => handleRegenerateOne(i)}
                  >
                    重生成此张
                  </Button>
                </div>
              ))}
            </Space>
            <Space wrap>
              <Button type="primary" loading={saving} onClick={handleConfirm}>
                {index < scenes.length - 1 ? '确认此场景，下一个' : '确认此场景，全部完成'}
              </Button>
              <Button onClick={() => setPhase('before')} disabled={regeneratingIndex !== null}>
                重新生成
              </Button>
            </Space>
          </Space>
        </Card>
      )}

      {/* 底部导航：上一步 / 下一步（下一个场景；末位进道具生成） */}
      <Space>
        <Button onClick={() => gotoStep(currentStep - 1)} disabled={saving}>
          上一步
        </Button>
        <Button type="primary" loading={saving} onClick={handleNext}>
          {index < scenes.length - 1 ? '下一步（下一个场景）' : '下一步（道具生成）'}
        </Button>
      </Space>

      <PreviewDocModal
        open={previewOpen}
        title={`场景 · ${scene?.name ?? ''}`}
        doc={previewDoc}
        onCancel={() => setPreviewOpen(false)}
      />
    </Space>
  )
}
