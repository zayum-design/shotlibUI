import { useEffect, useState } from 'react'
import { Button, Select, Space, Typography, message } from 'antd'
import { usePilotStore } from '@/modules/create/drama/pilot/persistence/projectStore'
import { getAgentTypesApi } from '@/modules/create/drama/pilot/api/scriptApi'
import type { AgentTypeItem } from '@/modules/create/drama/pilot/api/scriptApi'

/**
 * 子风格/画风条目（后端 agent-types.json 实际结构：{id,name,promptHint,...}。
 * 注意：scriptApi.ts 的 AgentTypeItem 把 subStyles/artStyles 声明为 string[]，
 * 与运行时结构不符，这里用扩展类型 + 断言兼容，不改 api 层）。
 */
interface StyleOptionItem {
  id?: string
  name: string
  promptHint?: string
  description?: string
}
type AgentTypeFull = Omit<AgentTypeItem, 'subStyles' | 'artStyles'> & {
  subStyles?: StyleOptionItem[]
  artStyles?: StyleOptionItem[]
}

/**
 * 步骤3：电影风格 / 子风格 / 画风（三级联动）
 * 下一步前先把风格三要素（含 promptHint）落库（saveProjectData）。
 */
export default function StepStyle() {
  const {
    currentStep, gotoStep, nextStep,
    agentType, subStyle, artStyle,
    setOption,
  } = usePilotStore()
  const [agentTypes, setAgentTypes] = useState<AgentTypeFull[]>([])
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    console.log('[pilot-step-3] 加载电影风格列表')
    getAgentTypesApi()
      .then((res) => setAgentTypes((res.data?.items ?? []) as AgentTypeFull[]))
      .catch((e) => {
        console.error('[pilot-step-3] 加载电影风格失败:', e)
        message.error('加载电影风格失败，请稍后重试')
      })
      .finally(() => setLoading(false))
  }, [])

  // 画风素材子分类系统提示词（4 组）：存量项目已有画风但没拉过时补拉一次
  // （派生值不入库，每次进入按 agentType+artStyle 重取）
  useEffect(() => {
    if (artStyle) {
    }
  }, [artStyle])

  const currentAgent = agentTypes.find((t) => t.id === agentType)
  const subStyles = currentAgent?.subStyles ?? []
  const artStyles = currentAgent?.artStyles ?? []

  const handleNext = async () => {
    setSaving(true)
    try {
      console.log('[pilot-step-3] 保存风格三要素:', { agentType, subStyle, artStyle })
      // 落库由 nextStep → persistForStep(3)=saveProjectData 统一完成
      await nextStep()
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      console.error('[pilot-step-3] 保存项目数据失败:', msg)
      message.error(`保存失败：${msg}`)
    } finally {
      setSaving(false)
    }
  }

  return (
    <div>
      <Typography.Title level={5}>风格与画风</Typography.Title>
      <Typography.Paragraph type="secondary">电影风格决定整体叙事气质；子风格与画风会作为提示词契约注入后续所有生成链路。</Typography.Paragraph>
      <Space direction="vertical" style={{ width: '100%' }} size={16}>
        <div>
          <Typography.Paragraph style={{ marginBottom: 8 }}>电影风格</Typography.Paragraph>
          <Select
            placeholder="电影风格"
            loading={loading}
            value={agentType || undefined}
            style={{ width: 320 }}
            options={agentTypes.map((t) => ({ label: t.name, value: t.id }))}
            onChange={(v) => {
              console.log('[pilot-step-3] 选择电影风格:', v)
              setOption('agentType', v)
              // 切换风格后清空子风格/画风（联动重置）
              setOption('subStyle', '')
              setOption('subStyleHint', '')
              setOption('artStyle', '')
              setOption('artStylePromptHint', '')
              // 画风清空 ⇒ 子分类提示词一并清空（避免残留上一族/上一画风的段）
            }}
          />
        </div>
        <div>
          <Typography.Paragraph style={{ marginBottom: 8 }}>子风格</Typography.Paragraph>
          <Select
            placeholder="子风格"
            disabled={!currentAgent || subStyles.length === 0}
            value={subStyle || undefined}
            style={{ width: 320 }}
            options={subStyles.map((s) => ({ label: s.name, value: s.id ?? s.name }))}
            onChange={(v) => {
              const item = subStyles.find((s) => (s.id ?? s.name) === v)
              console.log('[pilot-step-3] 选择子风格:', v, 'promptHint:', item?.promptHint ?? '')
              setOption('subStyle', v)
              setOption('subStyleHint', item?.promptHint ?? '')
            }}
          />
        </div>
        <div>
          <Typography.Paragraph style={{ marginBottom: 8 }}>画风</Typography.Paragraph>
          <Select
            placeholder="画风"
            disabled={!currentAgent || artStyles.length === 0}
            value={artStyle || undefined}
            style={{ width: 320 }}
            options={artStyles.map((s) => ({ label: s.name, value: s.id ?? s.name }))}
            onChange={(v) => {
              const item = artStyles.find((s) => (s.id ?? s.name) === v)
              console.log('[pilot-step-3] 选择画风:', v, 'promptHint:', item?.promptHint ?? '')
              setOption('artStyle', v)
              setOption('artStylePromptHint', item?.promptHint ?? '')
              // 视频画风描述默认值（2026-11-27 架构：video.md 正向；仅生成视频时提交）
              void (async () => {
                try {
                  const { apiRequest, buildUrl } = await import('../api/client')
                  const res = await apiRequest<{ artStyle: string; assets: Record<string, { positive: string; negative: string }> }>(
                    `/api/creator/script/art-style-prompts?artStyle=${encodeURIComponent(v)}`,
                  )
                  setOption('artStyleVideoPrompt', res?.data?.assets?.video?.positive ?? '')
                } catch (e) {
                  console.warn('[pilot-step-3] 视频画风描述拉取失败:', e)
                  setOption('artStyleVideoPrompt', '')
                }
              })()
              // 拉取该画风在四个素材子分类上的独立系统提示词（后端派生，单源）
            }}
          />
        </div>
        <Space>
          {currentStep > 0 && <Button onClick={() => gotoStep(currentStep - 1)}>上一步</Button>}
          <Button type="primary" loading={saving} disabled={!agentType || !subStyle || !artStyle} onClick={handleNext}>
            下一步
          </Button>
        </Space>
      </Space>
    </div>
  )
}
