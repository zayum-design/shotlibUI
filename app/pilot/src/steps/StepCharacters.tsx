import { useEffect, useState } from 'react'
import { Alert, Button, Card, Input, Space, Typography, message } from 'antd'
import { usePilotStore } from '@/persistence/projectStore'
import { runTask } from '@/tasks/taskStore'
import {
  generateAvatarApi,
  generateCharacterViewsApi,
  generateCharacterPortraitApi,
} from '@/api/characterApi'
import type {
  GenerateAvatarBody,
  GenerateAvatarData,
  GenerateCharacterViewsBody,
  GenerateCharacterViewsData,
  GenerateCharacterPortraitBody,
  GenerateCharacterPortraitData,
} from '@/api/characterApi'
import { buildGlobalPrompt } from '@/contracts/prompts'
import type { Character, CharacterImage } from '@/contracts/types'
import PreviewDocModal from './PreviewDocModal'
import type { PreviewDoc } from './PreviewDocModal'
import ModelSelect from './ModelSelect'
import ImageGrid from './ImageGrid'

/** 子阶段：头像 → 多视图 → 形象照 */
type SubPhase = 'avatar' | 'views' | 'portrait'
/** 阶段：生成前（可编辑提示词/预览/确认生成）| 已生成待确认（确认此结果/重新生成） */
type Phase = 'before' | 'generated'

const SUB_PHASE_TITLES: Record<SubPhase, string> = {
  avatar: '头像',
  views: '多视图（全身照）',
  portrait: '形象照',
}

/** 步骤6：逐角色确认生成（头像 → 多视图 → 形象照） */
export default function StepCharacters() {
  const {
    projectId,
    characters,
    era,
    subStyleHint,
    artStylePromptHint,
    imageModel,
    currentStep,
    setOption,
    gotoStep,
    markStepDone,
    saveAssets,
    saveProjectData,
  } = usePilotStore()

  const [index, setIndex] = useState(0)
  const [subPhase, setSubPhase] = useState<SubPhase>('avatar')
  const [phase, setPhase] = useState<Phase>('before')
  const [avatarPrompt, setAvatarPrompt] = useState('')
  const [portraitPrompt, setPortraitPrompt] = useState('')
  const [generating, setGenerating] = useState(false)
  const [saving, setSaving] = useState(false)
  const [allDone, setAllDone] = useState(false)
  const [previewOpen, setPreviewOpen] = useState(false)
  const [previewDoc, setPreviewDoc] = useState<PreviewDoc | null>(null)

  const c: Character | undefined = characters[index]

  // 切换角色/子阶段时重置本地编辑态（提示词默认值取角色当前字段）
  useEffect(() => {
    setAvatarPrompt(c?.avatarPrompt ?? '')
    setPortraitPrompt(c?.imagePrompt ?? '')
    setPhase('before')
  }, [index, subPhase, c?.id]) // eslint-disable-line react-hooks/exhaustive-deps

  /** 更新 store 中第 index 个角色（数组整体替换，符合 setOption 约定） */
  const patchCharacter = (patch: Partial<Character>) => {
    const next = characters.slice()
    if (!next[index]) return
    next[index] = { ...next[index], ...patch }
    setOption('characters', next)
  }

  const globalPrompt = buildGlobalPrompt(era, subStyleHint, artStylePromptHint)

  const guard = (): Character | null => {
    if (!projectId) {
      message.warning('请先完成项目创建')
      return null
    }
    if (!c) return null
    return c
  }

  /** 当前子阶段的提示词预览请求（preview=true，data.preview 为预览文档） */
  const handlePreview = async () => {
    const ch = guard()
    if (!ch) return
    setGenerating(true)
    try {
      if (subPhase === 'avatar') {
        const body: GenerateAvatarBody = {
          avatarPrompt,
          model: imageModel,
          globalPrompt,
          episodeNumber: 0,
          projectId: projectId ?? undefined,
          async: true,
          preview: true,
        }
        const res = await generateAvatarApi(ch.id, body)
        if (!res.success) throw new Error(res.error || res.message || '预览失败')
        setPreviewDoc(((res.data as unknown as Record<string, unknown>)?.preview as PreviewDoc) ?? { local: { body } })
      } else if (subPhase === 'views') {
        const body: GenerateCharacterViewsBody = {
          model: imageModel,
          referenceAvatarUrl: ch.avatarImages?.[0]?.imageUrl,
          globalPrompt,
          imagePrompt: ch.imagePrompt,
          aspectRatio: '16:9',
          episodeNumber: 0,
          projectId: projectId ?? undefined,
          async: true,
          preview: true,
        }
        const res = await generateCharacterViewsApi(ch.id, body)
        if (!res.success) throw new Error(res.error || res.message || '预览失败')
        setPreviewDoc(((res.data as unknown as Record<string, unknown>)?.preview as PreviewDoc) ?? { local: { body } })
      } else {
        const body: GenerateCharacterPortraitBody = {
          avatarUrl: ch.avatarImages?.[0]?.imageUrl ?? '',
          portraitPrompt,
          model: imageModel,
          globalPrompt,
          episodeNumber: 0,
          projectId: projectId ?? undefined,
          async: true,
          preview: true,
        }
        const res = await generateCharacterPortraitApi(ch.id, body)
        if (!res.success) throw new Error(res.error || res.message || '预览失败')
        setPreviewDoc(((res.data as unknown as Record<string, unknown>)?.preview as PreviewDoc) ?? { local: { body } })
      }
      setPreviewOpen(true)
      console.log('[pilot-step-6] 预览请求:', ch.name, SUB_PHASE_TITLES[subPhase])
    } catch (e) {
      console.error('[pilot-step-6] 预览失败:', e)
      message.error(e instanceof Error ? e.message : '预览请求失败')
    } finally {
      setGenerating(false)
    }
  }

  /** 当前子阶段的确认生成（async=true，经任务系统提交/轮询） */
  const handleGenerate = async () => {
    const ch = guard()
    if (!ch) return
    setGenerating(true)
    try {
      if (subPhase === 'avatar') {
        const data = await runTask<GenerateAvatarData>({
          type: 'character-avatar',
          name: `角色头像 · ${ch.name}`,
          submit: () =>
            generateAvatarApi(ch.id, {
              avatarPrompt,
              model: imageModel,
              globalPrompt,
              episodeNumber: 0,
              projectId: projectId ?? undefined,
              async: true,
            }),
        })
        const avatarImages: CharacterImage[] = data.avatarUrls.map((url, i) => ({
          assetId: data.avatarAssetIds?.[i],
          imageUrl: url,
        }))
        patchCharacter({ avatarImages })
        console.log('[pilot-step-6] 头像生成成功:', ch.name, data.avatarUrls.length, '张')
      } else if (subPhase === 'views') {
        const data = await runTask<GenerateCharacterViewsData>({
          type: 'character-views',
          name: `角色多视图 · ${ch.name}`,
          submit: () =>
            generateCharacterViewsApi(ch.id, {
              model: imageModel,
              referenceAvatarUrl: ch.avatarImages?.[0]?.imageUrl,
              globalPrompt,
              imagePrompt: ch.imagePrompt,
              aspectRatio: '16:9',
              episodeNumber: 0,
              projectId: projectId ?? undefined,
              async: true,
            }),
        })
        const multiViewImages: CharacterImage[] = data.fullBodyUrls.map((url, i) => ({
          assetId: data.fullBodyAssetIds?.[i],
          imageUrl: url,
          isPortrait: false,
        }))
        patchCharacter({ multiViewImages })
        console.log('[pilot-step-6] 多视图生成成功:', ch.name, data.fullBodyUrls.length, '张')
      } else {
        const avatarUrl = ch.avatarImages?.[0]?.imageUrl
        if (!avatarUrl) throw new Error('缺少头像参考图，请先生成头像')
        const data = await runTask<GenerateCharacterPortraitData>({
          type: 'character-portrait',
          name: `角色形象照 · ${ch.name}`,
          submit: () =>
            generateCharacterPortraitApi(ch.id, {
              avatarUrl,
              portraitPrompt,
              model: imageModel,
              globalPrompt,
              episodeNumber: 0,
              projectId: projectId ?? undefined,
              async: true,
            }),
        })
        const fullBodyImages: CharacterImage[] = data.portraitUrls.map((url, i) => ({
          assetId: data.portraitAssetIds?.[i],
          imageUrl: url,
          isPortrait: true,
          name: '形象照',
          episodeNumber: 0,
        }))
        patchCharacter({ fullBodyImages })
        console.log('[pilot-step-6] 形象照生成成功:', ch.name, data.portraitUrls.length, '张')
      }
      setPhase('generated')
    } catch (e) {
      console.error('[pilot-step-6] 生成失败:', e)
      message.error(e instanceof Error ? e.message : '生成失败')
    } finally {
      setGenerating(false)
    }
  }

  /** 确认当前子阶段结果，推进子阶段/角色 */
  const handleConfirm = () => {
    if (subPhase === 'avatar') {
      setSubPhase('views')
    } else if (subPhase === 'views') {
      setSubPhase('portrait')
    } else if (index >= characters.length - 1) {
      setAllDone(true)
      console.log('[pilot-step-6] 全部角色生成完成')
    } else {
      setIndex(index + 1)
      setSubPhase('avatar')
    }
  }

  /** 全部完成：权威保存 + 项目数据落库 + 进入下一步 */
  const handleFinish = async () => {
    setSaving(true)
    try {
      console.log('[pilot-step-6] 全部完成，保存并继续')
      await saveAssets()
      await saveProjectData()
      markStepDone(currentStep)
      gotoStep(currentStep + 1)
    } catch (e) {
      console.error('[pilot-step-6] 保存失败:', e)
      message.error(e instanceof Error ? e.message : '保存失败')
    } finally {
      setSaving(false)
    }
  }

  // ===== 空列表兜底：无角色时允许跳过本步骤 =====
  if (characters.length === 0) {
    return (
      <Space direction="vertical" style={{ width: '100%' }} size={16}>
        <Alert type="info" message="剧本分解未产出角色，本步骤可跳过" />
        <Space>
          <Button onClick={() => gotoStep(currentStep - 1)}>上一步</Button>
          <Button type="primary" loading={saving} onClick={handleFinish}>跳过并继续</Button>
        </Space>
      </Space>
    )
  }

  const currentImages: string[] =
    subPhase === 'avatar'
      ? (c?.avatarImages ?? []).map((i) => i.imageUrl).filter((u): u is string => Boolean(u))
      : subPhase === 'views'
        ? (c?.multiViewImages ?? []).map((i) => i.imageUrl).filter((u): u is string => Boolean(u))
        : (c?.fullBodyImages ?? []).map((i) => i.imageUrl).filter((u): u is string => Boolean(u))

  const promptEditable = subPhase !== 'views'

  return (
    <Space direction="vertical" style={{ width: '100%' }} size={16}>
      {/* 顶部进度 */}
      <Card size="small">
        <Space split="·" wrap>
          <Typography.Text strong>
            第 {index + 1} / {characters.length} 个角色
          </Typography.Text>
          <Typography.Text>当前环节：{SUB_PHASE_TITLES[subPhase]}</Typography.Text>
          <Typography.Text strong>{c?.name}</Typography.Text>
          {c?.age !== undefined && <Typography.Text type="secondary">年龄：{c.age}</Typography.Text>}
          {c?.gender && <Typography.Text type="secondary">{c.gender}</Typography.Text>}
        </Space>
        {c?.description && (
          <Typography.Paragraph type="secondary" style={{ marginTop: 8, marginBottom: 0 }}>
            {c.description}
          </Typography.Paragraph>
        )}
      </Card>

      {allDone ? (
        <Card size="small">
          <Space direction="vertical">
            <Typography.Text strong>全部 {characters.length} 个角色的头像/多视图/形象照均已确认</Typography.Text>
            <Button type="primary" loading={saving} onClick={handleFinish}>
              全部完成，保存并继续
            </Button>
          </Space>
        </Card>
      ) : (
        <>
          {/* 提示词展示（头像/形象照可编辑；多视图用角色 imagePrompt 直发） */}
          {subPhase === 'views' ? (
            <Card size="small" title="生成提示词（角色设定，由后端模板加工）">
              <Typography.Paragraph style={{ whiteSpace: 'pre-wrap', marginBottom: 0 }}>
                {c?.imagePrompt || '（空）'}
              </Typography.Paragraph>
            </Card>
          ) : (
            <Card size="small" title={`提示词（${SUB_PHASE_TITLES[subPhase]}）`}>
              <Input.TextArea
                rows={5}
                value={subPhase === 'avatar' ? avatarPrompt : portraitPrompt}
                disabled={phase === 'generated'}
                onChange={(e) => {
                  if (subPhase === 'avatar') {
                    setAvatarPrompt(e.target.value)
                    patchCharacter({ avatarPrompt: e.target.value })
                  } else {
                    setPortraitPrompt(e.target.value)
                  }
                }}
                placeholder="生成提示词"
              />
              {subPhase === 'portrait' && (
                <Typography.Text type="secondary" style={{ display: 'block', marginTop: 4 }}>
                  形象照提示词默认取角色设定提示词，可按需修改。
                </Typography.Text>
              )}
            </Card>
          )}

          {/* 操作区 */}
          <Space wrap>
            <ModelSelect kind="image" value={imageModel} onChange={(id) => setOption('imageModel', id)} disabled={generating} />
            <Button onClick={handlePreview} loading={generating} disabled={phase === 'generated'}>
              预览请求
            </Button>
            <Button
              type="primary"
              loading={generating}
              disabled={phase === 'generated' || (promptEditable && !(subPhase === 'avatar' ? avatarPrompt : portraitPrompt).trim())}
              onClick={handleGenerate}
            >
              确认生成
            </Button>
          </Space>

          {/* 已生成结果确认区 */}
          {phase === 'generated' && (
            <Card size="small" title={`生成结果 · ${SUB_PHASE_TITLES[subPhase]}`}>
              <Space direction="vertical" size={12} style={{ width: '100%' }}>
                <ImageGrid images={currentImages} />
                <Space wrap>
                  <Button type="primary" onClick={handleConfirm}>
                    确认此结果
                  </Button>
                  <Button onClick={() => setPhase('before')}>重新生成</Button>
                </Space>
              </Space>
            </Card>
          )}
        </>
      )}

      <Space>
        <Button onClick={() => gotoStep(currentStep - 1)} disabled={saving}>
          上一步
        </Button>
      </Space>

      <PreviewDocModal
        open={previewOpen}
        title={`角色 · ${c?.name ?? ''} · ${SUB_PHASE_TITLES[subPhase]}`}
        doc={previewDoc}
        onCancel={() => setPreviewOpen(false)}
      />
    </Space>
  )
}
