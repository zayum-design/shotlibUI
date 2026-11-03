import { useEffect, useState } from 'react'
import { Button, Input, Space, Typography, message } from 'antd'
import { usePilotStore } from '@/modules/create/drama/pilot/persistence/projectStore'
import { getGenresApi, getAgentTypesApi } from '@/modules/create/drama/pilot/api/scriptApi'
import type { GenreItem, AgentTypeItem } from '@/modules/create/drama/pilot/api/scriptApi'

/**
 * 步骤0：建立项目
 * 创建项目 → 拉取模型注册表（ensureModelsLoaded 懒加载，老项目载入路径同样走它）→ 进入下一步。
 * 已创建项目则展示已建状态，只允许继续。
 */
export default function StepProject() {
  const { currentStep, gotoStep, nextStep, projectId, projectName, createProject } = usePilotStore()
  const [name, setName] = useState('')
  const [creating, setCreating] = useState(false)
  // 预取选项数据存组件 state（步骤2/3 会自己再拉，这里仅作预热缓存用途）
  const [presetOptions, setPresetOptions] = useState<{ genres: GenreItem[]; agentTypes: AgentTypeItem[] }>({ genres: [], agentTypes: [] })

  useEffect(() => {
    console.log('[pilot-step-0] 预取剧本类型/电影风格列表')
    Promise.all([getGenresApi(), getAgentTypesApi()])
      .then(([genresRes, agentRes]) => {
        setPresetOptions({ genres: genresRes.data?.items ?? [], agentTypes: agentRes.data?.items ?? [] })
      })
      .catch((e) => console.warn('[pilot-step-0] 预取选项失败（不影响主流程）', e))
  }, [])

  async function handleCreate() {
    const trimmed = name.trim()
    if (!trimmed) {
      message.warning('请输入项目名称')
      return
    }
    setCreating(true)
    try {
      console.log('[pilot-step-0] 创建项目:', trimmed)
      await createProject(trimmed)
      // 项目创建后拉取模型注册表并为空模型字段补默认值
      await usePilotStore.getState().ensureModelsLoaded()
      message.success('项目创建成功')
      await nextStep()
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      console.error('[pilot-step-0] 创建项目失败:', msg)
      message.error(`创建项目失败：${msg}`)
    } finally {
      setCreating(false)
    }
  }

  const handleNext = () => {
    nextStep().catch((e) => message.error(`保存失败：${e instanceof Error ? e.message : String(e)}`))
  }

  return (
    <div>
      <Typography.Title level={5}>建立项目</Typography.Title>
      <Typography.Paragraph type="secondary">
        项目是所有剧本、角色、场景、道具与视频的归属容器，后续步骤生成的内容都会保存到该项目下。
      </Typography.Paragraph>
      {projectId ? (
        <Space direction="vertical" style={{ width: '100%' }} size={16}>
          <Typography.Text>
            项目已创建：<Typography.Text strong>{projectName}</Typography.Text>
          </Typography.Text>
          <Space>
            {currentStep > 0 && <Button onClick={() => gotoStep(currentStep - 1)}>上一步</Button>}
            <Button type="primary" onClick={handleNext}>下一步</Button>
          </Space>
        </Space>
      ) : (
        <Space direction="vertical" style={{ width: '100%' }} size={16}>
          <Input
            placeholder="输入项目名称（如：我的第一部短剧）"
            value={name}
            onChange={(e) => setName(e.target.value)}
            onPressEnter={handleCreate}
            style={{ maxWidth: 420 }}
          />
          <Space>
            {currentStep > 0 && <Button onClick={() => gotoStep(currentStep - 1)}>上一步</Button>}
            <Button type="primary" loading={creating} onClick={handleCreate}>创建项目</Button>
          </Space>
        </Space>
      )}
    </div>
  )
}
