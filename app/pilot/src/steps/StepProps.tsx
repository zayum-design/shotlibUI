import { useEffect, useState } from 'react'
import { Alert, Button, Card, Input, Select, Space, Tag, Typography, message } from 'antd'
import { usePilotStore } from '@/persistence/projectStore'
import { runTask } from '@/tasks/taskStore'
import { generateImageApi } from '@/api/imageApi'
import type { GenerateImageBody, GenerateImageData } from '@/api/imageApi'
import { buildPropFullPrompt } from '@/contracts/prompts'
import type { Prop } from '@/contracts/types'
import PreviewDocModal from './PreviewDocModal'
import type { PreviewDoc } from './PreviewDocModal'
import ModelSelect from './ModelSelect'
import ImageGrid from './ImageGrid'

/** 阶段：生成前（可编辑提示词/预览/确认生成）| 已生成待确认（确认此结果/重新生成） */
type Phase = 'before' | 'generated'

/** 步骤8：逐道具确认生成（每次 1 张，整体重新生成） */
export default function StepProps() {
  const {
    projectId,
    props: propList,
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
  const [saving, setSaving] = useState(false)
  const [previewOpen, setPreviewOpen] = useState(false)
  const [previewDoc, setPreviewDoc] = useState<PreviewDoc | null>(null)

  const prop: Prop | undefined = propList[index]
  const withImagesCount = propList.filter((pr) => (pr.imageUrls?.length ?? 0) > 0).length

  // 切换道具或图片回填（hydrate 异步）时重置本地编辑态，依赖含 imageUrls 长度（同 StepScenes）
  useEffect(() => {
    setPrompt(prop ? buildPropFullPrompt(prop, artStylePromptHint) : '')
    setPhase(prop?.imageUrls?.length ? 'generated' : 'before')
  }, [index, prop?.id, prop?.imageUrls?.length]) // eslint-disable-line react-hooks/exhaustive-deps

  /** 更新 store 中第 index 个道具（数组整体替换，符合 setOption 约定） */
  const patchProp = (patch: Partial<Prop>) => {
    const next = propList.slice()
    if (!next[index]) return
    next[index] = { ...next[index], ...patch }
    setOption('props', next)
  }

  const guard = (): Prop | null => {
    if (!projectId) {
      message.warning('请先完成项目创建')
      return null
    }
    if (!prop) return null
    return prop
  }

  const buildBody = (overrides: Partial<GenerateImageBody> = {}): GenerateImageBody => ({
    prompt,
    model: imageModel,
    numImages: 1,
    // 与 creator 对齐：道具与场景同为无人物物体，globalPrompt 用 sceneStylePrompt（禁人物）
    globalPrompt: era?.sceneStylePrompt || undefined,
    promptType: 'prop',
    assetType: 'prop_image',
    episodeNumber: 0,
    projectType: 'drama',
    projectId: projectId ?? undefined,
    async: true,
    ...overrides,
  })

  /** 提示词预览请求（preview=true，data.preview 为预览文档） */
  const handlePreview = async () => {
    const p = guard()
    if (!p) return
    setGenerating(true)
    try {
      const body = buildBody({ preview: true })
      const res = await generateImageApi(body)
      if (!res.success) throw new Error(res.error || res.message || '预览失败')
      setPreviewDoc(((res.data as unknown as Record<string, unknown>)?.preview as PreviewDoc) ?? { local: { body } })
      setPreviewOpen(true)
      console.log('[pilot-step-8] 预览请求:', p.name)
    } catch (e) {
      console.error('[pilot-step-8] 预览失败:', e)
      message.error(e instanceof Error ? e.message : '预览请求失败')
    } finally {
      setGenerating(false)
    }
  }

  /** 确认生成 1 张道具图（async=true，经任务系统提交/轮询） */
  const handleGenerate = async () => {
    const p = guard()
    if (!p) return
    setGenerating(true)
    try {
      const data = await runTask<GenerateImageData>({
        type: 'prop-image',
        name: `道具图 · ${p.name}`,
        submit: () => generateImageApi(buildBody()),
      })
      patchProp({ imageUrls: data.images, imageAssetIds: data.assetIds ?? [] })
      setPhase('generated')
      console.log('[pilot-step-8] 道具生成成功:', p.name, data.images.length, '张')
    } catch (e) {
      console.error('[pilot-step-8] 道具生成失败:', e)
      message.error(e instanceof Error ? e.message : '生成失败')
    } finally {
      setGenerating(false)
    }
  }

  /** 全部完成：权威保存 + 项目数据落库 + 进入下一步 */
  const handleFinish = async () => {
    setSaving(true)
    try {
      console.log('[pilot-step-8] 全部道具确认完成，保存并继续')
      // 落库由 nextStep → persistForStep=saveAssets+saveProjectData 统一完成
      await nextStep()
    } catch (e) {
      console.error('[pilot-step-8] 保存失败:', e)
      message.error(e instanceof Error ? e.message : '保存失败')
    } finally {
      setSaving(false)
    }
  }

  /** 确认当前道具 → 下一个；最后一个完成后保存进入下一步 */
  const handleConfirm = () => {
    if (index < propList.length - 1) {
      setIndex(index + 1)
    } else {
      void handleFinish()
    }
  }

  /** 底部「下一步」：中间道具先落库再切换；最后一个道具保存并进入关系网确认（步骤9） */
  const handleNext = async () => {
    setSaving(true)
    try {
      if (index < propList.length - 1) {
        console.log('[pilot-step-8] 保存并进入下一个道具')
        await saveAssets()
        setIndex(index + 1)
      } else {
        console.log('[pilot-step-8] 最后一个道具，保存并进入关系网确认')
        await nextStep()
      }
    } catch (e) {
      console.error('[pilot-step-8] 保存失败:', e)
      message.error(e instanceof Error ? e.message : '保存失败')
    } finally {
      setSaving(false)
    }
  }

  // ===== 空列表兜底：无道具时允许跳过本步骤 =====
  if (propList.length === 0) {
    return (
      <Space direction="vertical" style={{ width: '100%' }} size={16}>
        <Alert type="info" message="剧本分解未产出道具，本步骤可跳过" />
        <Space>
          <Button onClick={() => gotoStep(currentStep - 1)}>上一步</Button>
          <Button type="primary" loading={saving} onClick={handleFinish}>
            跳过并继续
          </Button>
        </Space>
      </Space>
    )
  }

  const images = prop?.imageUrls ?? []

  return (
    <Space direction="vertical" style={{ width: '100%' }} size={16}>
      {/* 顶部进度 */}
      <Card size="small">
        <Space split="·" wrap>
          <Typography.Text strong>
            第 {index + 1} / {propList.length} 个道具
          </Typography.Text>
          <Select
            size="small"
            style={{ minWidth: 240 }}
            value={index}
            onChange={(i) => setIndex(i)}
            options={propList.map((pr, i) => ({
              value: i,
              label: `${i + 1}. ${pr.name}${(pr.imageUrls?.length ?? 0) > 0 ? '（有图）' : '（无图）'}`,
            }))}
          />
          <Tag color={withImagesCount > 0 ? 'blue' : 'default'}>有图 {withImagesCount} / {propList.length}</Tag>
          <Typography.Text strong>{prop?.name}</Typography.Text>
        </Space>
        {prop?.description && (
          <Typography.Paragraph type="secondary" style={{ marginTop: 8, marginBottom: 0 }}>
            {prop.description}
          </Typography.Paragraph>
        )}
      </Card>

      {/* 提示词展示（可编辑，编辑写回 prop.imagePrompt；生成时用拼接后的编辑值） */}
      <Card size="small" title="道具生成提示词（含画风与纯道具特写后缀，可编辑）">
        <Input.TextArea
          rows={5}
          value={prompt}
          disabled={phase === 'generated'}
          onChange={(e) => {
            setPrompt(e.target.value)
            patchProp({ imagePrompt: e.target.value })
          }}
          placeholder="道具生成提示词"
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

      {/* 已生成结果确认区 */}
      {phase === 'generated' && (
        <Card size="small" title="生成结果（点击可放大）">
          <Space direction="vertical" size={12} style={{ width: '100%' }}>
            <ImageGrid images={images} assetIds={prop?.imageAssetIds} />
            <Space wrap>
              <Button type="primary" loading={saving} onClick={handleConfirm}>
                {index < propList.length - 1 ? '确认此道具，下一个' : '全部完成，保存并继续'}
              </Button>
              <Button onClick={() => setPhase('before')} disabled={saving}>
                重新生成
              </Button>
            </Space>
          </Space>
        </Card>
      )}

      {/* 底部导航：上一步 / 下一步（下一个道具；末位进关系网确认） */}
      <Space>
        <Button onClick={() => gotoStep(currentStep - 1)} disabled={saving}>
          上一步
        </Button>
        <Button type="primary" loading={saving} onClick={handleNext}>
          {index < propList.length - 1 ? '下一步（下一个道具）' : '下一步（关系网确认）'}
        </Button>
      </Space>

      <PreviewDocModal
        open={previewOpen}
        title={`道具 · ${prop?.name ?? ''}`}
        doc={previewDoc}
        onCancel={() => setPreviewOpen(false)}
      />
    </Space>
  )
}
