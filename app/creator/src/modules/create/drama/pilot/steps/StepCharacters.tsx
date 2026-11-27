import { useEffect, useMemo, useState } from 'react'
import { Alert, Button, Card, Image, Input, Space, Tag, Typography, message, theme as antdTheme } from 'antd'
import { usePilotStore } from '@/modules/create/drama/pilot/persistence/projectStore'
import { runTask } from '@/modules/create/drama/pilot/tasks/taskStore'
import { useIsMobile } from '@/modules/create/drama/pilot/hooks/useIsMobile'
import {
  generateAvatarApi,
  generateCharacterViewsApi,
  generateCharacterPortraitApi,
} from '@/modules/create/drama/pilot/api/characterApi'
import type {
  GenerateAvatarBody,
  GenerateAvatarData,
  GenerateCharacterViewsBody,
  GenerateCharacterViewsData,
  GenerateCharacterPortraitBody,
  GenerateCharacterPortraitData,
} from '@/modules/create/drama/pilot/api/characterApi'
import { buildGlobalPrompt } from '@/modules/create/drama/pilot/contracts/prompts'
import {
  buildAvatarIndexMap,
  resolveAvatarRealIndex,
} from '@/modules/create/drama/pilot/utils/avatarCandidates'
import type { Character, CharacterImage } from '@/modules/create/drama/pilot/contracts/types'
import ModelSelect from './ModelSelect'

/** 生成区块 key：头像 / 多视图 / 形象照槽位（`portrait-${槽位下标}`，每槽独立提示词与生成） */
type GenKey = 'avatar' | 'views' | `portrait-${number}`

/** 步骤6：逐角色生成（头像投票 / 多视图 / 形象照 三区同屏展示）
 * 下一步 = 下一个角色（及时落库）；最后一个角色的下一步 = 保存并进入场景生成（步骤7）。
 */
export default function StepCharacters() {
  const isMobile = useIsMobile()
  const { token } = antdTheme.useToken()
  const {
    projectId,
    characters,
    era,
    subStyleHint,
    artStylePromptHint,
    artStyleSystemPrompts,
    imageModel,
    currentStep,
    setOption,
    gotoStep,
    nextStep,
    saveAssets,
  } = usePilotStore()

  const [index, setIndex] = useState(0)
  const [avatarPrompt, setAvatarPrompt] = useState('')
  /** 各区块/槽位独立生成中标记（互不影响，可同时排队） */
  const [generating, setGenerating] = useState<Record<string, boolean>>({})
  const [saving, setSaving] = useState(false)

  const c: Character | undefined = characters[index]

  // 切换角色时重置本地编辑态（头像提示词取角色当前字段；形象照提示词在槽位数据内）
  useEffect(() => {
    setAvatarPrompt(c?.avatarPrompt ?? '')
  }, [index, c?.id]) // eslint-disable-line react-hooks/exhaustive-deps

  /** 更新 store 中第 index 个角色（数组整体替换，符合 setOption 约定） */
  const patchCharacter = (patch: Partial<Character>) => {
    const next = characters.slice()
    if (!next[index]) return
    next[index] = { ...next[index], ...patch }
    setOption('characters', next)
  }

  const globalPrompt = buildGlobalPrompt(era, subStyleHint, artStylePromptHint)

  /** 当前投票选中的头像 URL（多视图/形象照的参考图） */
  const selectedAvatarUrl = c?.avatarImages?.[c?.currentAvatarIndex || 0]?.imageUrl

  // ===== 形象照槽位：每个槽位独立提示词 + 独立生成（prompt 存 CharacterImage.prompt，与 creator 同字段） =====
  const portraitSlots = c?.fullBodyImages ?? []

  const patchPortraitSlot = (i: number, patch: Partial<CharacterImage>) => {
    const slots = portraitSlots.slice()
    if (!slots[i]) return
    slots[i] = { ...slots[i], ...patch }
    patchCharacter({ fullBodyImages: slots })
  }

  /** 添加形象照槽位：默认提示词取角色设定，上限 9（与 creator MAX_PORTRAITS_PER_CHARACTER 一致） */
  const addPortraitSlot = () => {
    if (portraitSlots.length >= 9) {
      message.warning('形象照最多 9 张')
      return
    }
    patchCharacter({
      fullBodyImages: [
        ...portraitSlots,
        { isPortrait: true, name: `形象照${portraitSlots.length + 1}`, prompt: c?.imagePrompt ?? '', episodeNumber: 0 },
      ],
    })
  }

  const removePortraitSlot = (i: number) => {
    const slots = portraitSlots.slice()
    slots.splice(i, 1)
    patchCharacter({ fullBodyImages: slots })
  }

  const guard = (): Character | null => {
    if (!projectId) {
      message.warning('请先完成项目创建')
      return null
    }
    if (!c) return null
    return c
  }

  
  /** 确认生成（async=true，经任务系统提交/轮询）；头像候选追加供投票，多视图/形象照按槽位替换 */
  const handleGenerate = async (key: GenKey) => {
    const ch = guard()
    if (!ch) return
    setGenerating((g) => ({ ...g, [key]: true }))
    try {
      if (key === 'avatar') {
        const data = await runTask<GenerateAvatarData>({
          type: 'character-avatar',
          // 条目名/模型/提示词与 PC 同口径（任务面板两端长得一样，2026-11-07）
          name: `生成角色头像: ${ch.name}`,
          modelVariant: imageModel,
          prompt: avatarPrompt,
          submit: () =>
            generateAvatarApi(ch.id, {
              avatarPrompt,
              model: imageModel,
              globalPrompt,
              styleHint: artStylePromptHint || undefined,
              // 画风素材子分类系统提示词（头像段：画风相关的头饰/耳饰/帽冠）
              styleSystemPrompt: artStyleSystemPrompts?.avatar || undefined,
              episodeNumber: 0,
              projectId: projectId ?? undefined,
              async: true,
            }),
        })
        const avatarImages: CharacterImage[] = data.avatarUrls.map((url, i) => ({
          assetId: data.avatarAssetIds?.[i],
          imageUrl: url,
        }))
        // 追加候选（保留历史供投票），投票选中项下标不变
        patchCharacter({ avatarImages: [...(ch.avatarImages ?? []), ...avatarImages] })
        console.log('[pilot-step-6] 头像生成成功:', ch.name, data.avatarUrls.length, '张, 累计候选', (ch.avatarImages ?? []).length + avatarImages.length)
      } else if (key === 'views') {
        if (!selectedAvatarUrl) throw new Error('缺少头像参考图，请先生成头像并投票选中')
        const data = await runTask<GenerateCharacterViewsData>({
          type: 'character-views',
          name: `生成角色全身照: ${ch.name}`,
          modelVariant: imageModel,
          prompt: ch.imagePrompt,
          submit: () =>
            generateCharacterViewsApi(ch.id, {
              model: imageModel,
              referenceAvatarUrl: selectedAvatarUrl,
              globalPrompt,
              styleHint: artStylePromptHint || undefined,
              // 画风素材子分类系统提示词（形象照多视图段：年代服饰/鞋履/手上饰物）
              styleSystemPrompt: artStyleSystemPrompts?.portrait || undefined,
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
        // 形象照槽位：结果写回该槽位（imageUrl/assetId + prompt 固化）
        if (!selectedAvatarUrl) throw new Error('缺少头像参考图，请先生成头像并投票选中')
        const slotIndex = Number(key.slice('portrait-'.length))
        const slotPrompt = ch.fullBodyImages?.[slotIndex]?.prompt ?? ''
        if (!slotPrompt.trim()) throw new Error('请先填写该形象照的提示词')
        const data = await runTask<GenerateCharacterPortraitData>({
          type: 'character-portrait',
          name: `生成角色形象照: ${ch.name}`,
          modelVariant: imageModel,
          prompt: slotPrompt,
          submit: () =>
            generateCharacterPortraitApi(ch.id, {
              avatarUrl: selectedAvatarUrl,
              portraitPrompt: slotPrompt,
              model: imageModel,
              globalPrompt,
              styleHint: artStylePromptHint || undefined,
              // 画风素材子分类系统提示词（形象照多视图段）
              styleSystemPrompt: artStyleSystemPrompts?.portrait || undefined,
              episodeNumber: 0,
              projectId: projectId ?? undefined,
              async: true,
            }),
        })
        const url = data.portraitUrls[0]
        if (!url) throw new Error('形象照生成未返回图片')
        patchPortraitSlot(slotIndex, {
          assetId: data.portraitAssetIds?.[0],
          imageUrl: url,
          prompt: slotPrompt,
          isPortrait: true,
          episodeNumber: 0,
        })
        console.log('[pilot-step-6] 形象照生成成功:', ch.name, '槽位', slotIndex + 1)
      }
    } catch (e) {
      console.error('[pilot-step-6] 生成失败:', e)
      message.error(e instanceof Error ? e.message : '生成失败')
    } finally {
      setGenerating((g) => ({ ...g, [key]: false }))
    }
  }

  /**
   * 头像候选「渲染下标 → 原数组下标」的映射。
   *
   * ⚠️ 渲染时只显示**有 imageUrl 的**候选（avatarList 是过滤后的），
   *   而 `currentAvatarIndex` 的语义是**原数组 avatarImages 的下标**
   *   （多视图/形象照取 `avatarImages[currentAvatarIndex].imageUrl`，
   *    agent 读回时也是按原数组下标取）。
   *   `avatarImages` 里可能混有**解析不出 URL 的条目**
   *   （assetId 缺失 / image_asset 行被回收 / 生成中占位）⇒ 过滤后下标与原下标**错位**，
   *   直接把渲染下标写进 currentAvatarIndex 会**选错图** ⇒ 投票时必须做下标映射。
   */
  const avatarIndexMap = useMemo(
    () => buildAvatarIndexMap(c?.avatarImages),
    [c?.avatarImages],
  )

  /**
   * 头像投票：点选候选设为当前头像（多视图/形象照以当前头像为参考图）。
   *
   * ⚠️ **点选后立即落库**（2026-11-16）：此前只改内存，要等用户点「下一步」才 saveAssets；
   *   于是「用户投票选头像」这个决定在页面上看得见、库里读不到 ⇒
   *   页面外的 agent（pilot-auto-run skill）无法得知用户选了哪张 ⇒
   *   「生成候选 → 用户确认采用 → 继续生成多视图/形象照」这条链路断在这里。
   *   现在投票即刻写库（currentAvatarIndex + 候选数组），agent 可直接读回。
   */
  const voteAvatar = (renderIndex: number) => {
    // 渲染下标 → 原数组下标（错位会导致选错图）
    const realIndex = resolveAvatarRealIndex(avatarIndexMap, renderIndex)
    if (realIndex === undefined) {
      console.warn('[pilot-step-6] 头像投票下标映射失败，忽略:', renderIndex)
      return
    }
    patchCharacter({ currentAvatarIndex: realIndex })
    console.log('[pilot-step-6] 头像投票:', c?.name, '选中候选 #', renderIndex + 1, '(原数组下标', realIndex, ')')
    // 落库失败不阻断投票（用户仍能继续操作），但要留日志
    void saveAssets().catch((e) => {
      console.warn('[pilot-step-6] 头像投票落库失败（选中状态仅在内存）:', e)
    })
  }

  /** 下一步：中间角色先落库再切换；最后一个角色保存并进入场景生成（步骤7） */
  const handleNext = async () => {
    setSaving(true)
    try {
      if (index < characters.length - 1) {
        console.log('[pilot-step-6] 保存并进入下一个角色')
        await saveAssets()
        setIndex(index + 1)
      } else {
        console.log('[pilot-step-6] 最后一个角色，保存并进入场景生成')
        await nextStep()
      }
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
          <Button type="primary" loading={saving} onClick={handleNext}>跳过并继续</Button>
        </Space>
      </Space>
    )
  }

  const avatarList = (c?.avatarImages ?? []).filter((i) => i.imageUrl)
  const viewList = (c?.multiViewImages ?? []).filter((i) => i.imageUrl)
  const portraitList = (c?.fullBodyImages ?? []).filter((i) => i.imageUrl)
  const currentAvatarIndex = c?.currentAvatarIndex || 0

  return (
    <Space direction="vertical" style={{ width: '100%' }} size={16}>
      {/* 顶部进度 */}
      <Card size="small">
        <Space split="·" wrap>
          <Typography.Text strong>
            第 {index + 1} / {characters.length} 个角色
          </Typography.Text>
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

      {/* 区块一：头像（提示词 + 候选投票） */}
      <Card
        size="small"
        title="头像"
        extra={!isMobile && (
          <Space wrap>
            <ModelSelect kind="image" value={imageModel} onChange={(id) => setOption('imageModel', id)} disabled={!!generating['avatar']} />
            <Button
              size="small"
              type="primary"
              loading={!!generating['avatar']}
              disabled={!avatarPrompt.trim()}
              onClick={() => handleGenerate('avatar')}
            >
              {avatarList.length > 0 ? '再生成一组' : '生成头像'}
            </Button>
          </Space>
        )}
      >
        <Space direction="vertical" size={12} style={{ width: '100%' }}>
          {/* 手机端：操作区移到内容区顶部占满换行（Card extra 在窄屏天然拥挤） */}
          {isMobile && (
            <Space wrap style={{ width: '100%', rowGap: 6 }}>
              <ModelSelect kind="image" value={imageModel} onChange={(id) => setOption('imageModel', id)} disabled={!!generating['avatar']} />
              <Button
                size="small"
                type="primary"
                loading={!!generating['avatar']}
                disabled={!avatarPrompt.trim()}
                onClick={() => handleGenerate('avatar')}
              >
                {avatarList.length > 0 ? '再生成一组' : '生成头像'}
              </Button>
            </Space>
          )}
          <div>
            <Typography.Text type="secondary" style={{ display: 'block', marginBottom: 4 }}>头像提示词</Typography.Text>
            <Input.TextArea
              rows={3}
              value={avatarPrompt}
              onChange={(e) => {
                setAvatarPrompt(e.target.value)
                patchCharacter({ avatarPrompt: e.target.value })
              }}
              placeholder="头像生成提示词"
            />
          </div>
          {avatarList.length > 0 ? (
            <div>
              <Typography.Text type="secondary" style={{ display: 'block', marginBottom: 8 }}>
                已生成头像（点击投票选中，多视图/形象照将以当前头像为参考图）
              </Typography.Text>
              <Space wrap>
                {avatarList.map((img, i) => {
                  const selected = i === currentAvatarIndex
                  return (
                    <div key={img.assetId || img.imageUrl || i} style={{ textAlign: 'center', cursor: 'pointer' }} onClick={() => voteAvatar(i)}>
                      <Image
                        src={img.imageUrl}
                        width={120}
                        height={120}
                        preview={{ mask: '放大' }}
                        style={{
                          objectFit: 'cover',
                          borderRadius: 8,
                          border: selected ? '3px solid #1677ff' : '3px solid transparent',
                        }}
                      />
                      <div>
                        <Tag color={selected ? 'blue' : 'default'} style={{ marginTop: 4 }}>
                          {selected ? '✓ 当前' : `投票 #${i + 1}`}
                        </Tag>
                      </div>
                    </div>
                  )
                })}
              </Space>
            </div>
          ) : (
            <Typography.Text type="secondary">尚未生成头像</Typography.Text>
          )}
        </Space>
      </Card>

      {/* 区块二：多视图（提示词只读 + 已生成图） */}
      <Card
        size="small"
        title="多视图（全身照）"
        extra={!isMobile && (
          <Space wrap>
            <Button
              size="small"
              type="primary"
              loading={!!generating['views']}
              disabled={!selectedAvatarUrl}
              onClick={() => handleGenerate('views')}
            >
              {viewList.length > 0 ? '重新生成' : '生成多视图'}
            </Button>
          </Space>
        )}
      >
        <Space direction="vertical" size={12} style={{ width: '100%' }}>
          {isMobile && (
            <Space wrap style={{ width: '100%', rowGap: 6 }}>
              <Button
                size="small"
                type="primary"
                loading={!!generating['views']}
                disabled={!selectedAvatarUrl}
                onClick={() => handleGenerate('views')}
              >
                {viewList.length > 0 ? '重新生成' : '生成多视图'}
              </Button>
            </Space>
          )}
          <div>
            <Typography.Text type="secondary" style={{ display: 'block', marginBottom: 4 }}>多视图提示词（角色设定，由后端模板加工）</Typography.Text>
            <Typography.Paragraph style={{ whiteSpace: 'pre-wrap', marginBottom: 0, background: token.colorFillTertiary, padding: 8, borderRadius: 6 }}>
              {c?.imagePrompt || '（空）'}
            </Typography.Paragraph>
          </div>
          {viewList.length > 0 ? (
            <Space wrap>
              {viewList.map((img, i) => (
                <div key={img.assetId || img.imageUrl || i} style={{ textAlign: 'center' }}>
                  {/* 宽度固定 160、高度 auto（自然比例） */}
                  <Image src={img.imageUrl} width={160} preview={{ mask: '放大' }} style={{ borderRadius: 8 }} />
                  <div><Tag style={{ marginTop: 4 }}>#{i + 1}</Tag></div>
                </div>
              ))}
            </Space>
          ) : (
            <Typography.Text type="secondary">尚未生成多视图</Typography.Text>
          )}
        </Space>
      </Card>

      {/* 区块三：形象照（多槽位，每个槽位独立提示词 + 独立生成） */}
      <Card
        size="small"
        title="形象照（每个槽位独立提示词，可添加多张）"
        extra={!isMobile && (
          <Space wrap>
            <ModelSelect kind="image" value={imageModel} onChange={(id) => setOption('imageModel', id)} disabled={Object.values(generating).some(Boolean)} />
            <Button size="small" onClick={addPortraitSlot} disabled={portraitSlots.length >= 9}>
              添加形象照
            </Button>
          </Space>
        )}
      >
        <Space direction="vertical" size={12} style={{ width: '100%' }}>
          {isMobile && (
            <Space wrap style={{ width: '100%', rowGap: 6 }}>
              <ModelSelect kind="image" value={imageModel} onChange={(id) => setOption('imageModel', id)} disabled={Object.values(generating).some(Boolean)} />
              <Button size="small" onClick={addPortraitSlot} disabled={portraitSlots.length >= 9}>添加形象照</Button>
            </Space>
          )}
          {portraitSlots.length === 0 && (
            <Typography.Text type="secondary">尚未添加形象照，点击右上角「添加形象照」创建槽位（最多 9 张）</Typography.Text>
          )}
          {portraitSlots.map((slot, i) => {
            const slotKey: GenKey = `portrait-${i}`
            const gen = generating[slotKey]
            return (
              <Card
                key={slot.assetId || i}
                size="small"
                type="inner"
                title={`${slot.name || `形象照 ${i + 1}`}${slot.imageUrl ? '' : '（未生成）'}`}
                extra={
                  <Space wrap>
                    <Button
                      size="small"
                      type="primary"
                      loading={gen}
                      disabled={!selectedAvatarUrl || !(slot.prompt ?? '').trim()}
                      onClick={() => handleGenerate(slotKey)}
                    >
                      {slot.imageUrl ? '重新生成' : '生成'}
                    </Button>
                    <Button size="small" danger onClick={() => removePortraitSlot(i)}>删除</Button>
                  </Space>
                }
              >
                <Space direction="vertical" size={8} style={{ width: '100%' }}>
                  <Input
                    size="small"
                    value={slot.name ?? ''}
                    onChange={(e) => patchPortraitSlot(i, { name: e.target.value })}
                    placeholder="形象照名称（如：李艾艾-素裙出行照）"
                  />
                  <Input.TextArea
                    rows={2}
                    value={slot.prompt ?? ''}
                    onChange={(e) => patchPortraitSlot(i, { prompt: e.target.value })}
                    placeholder="该形象照的独立提示词（默认取角色设定提示词，可按需修改）"
                  />
                  {slot.imageUrl ? (
                    // 宽度固定 160、高度 auto（自然比例）
                    <Image src={slot.imageUrl} width={160} preview={{ mask: '放大' }} style={{ borderRadius: 8 }} />
                  ) : (
                    <Typography.Text type="secondary">填写提示词后点击「生成」</Typography.Text>
                  )}
                </Space>
              </Card>
            )
          })}
        </Space>
      </Card>

      {/* 底部导航：上一步 / 下一步（下一个角色；末位进场景生成） */}
      <Space>
        <Button onClick={() => gotoStep(currentStep - 1)} disabled={saving}>
          上一步
        </Button>
        <Button type="primary" loading={saving} onClick={handleNext}>
          {index < characters.length - 1 ? '下一步（下一个角色）' : '下一步（场景生成）'}
        </Button>
      </Space>

    </Space>
  )
}
