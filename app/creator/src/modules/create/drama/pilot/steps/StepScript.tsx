import { useState } from 'react'
import { useIsMobile } from '@/modules/create/drama/pilot/hooks/useIsMobile'
import { Button, Input, Modal, Space, Typography, message, theme as antdTheme } from 'antd'
import { usePilotStore } from '@/modules/create/drama/pilot/persistence/projectStore'
import { runTask } from '@/modules/create/drama/pilot/tasks/taskStore'
import ModelSelect from './ModelSelect'
import { generateScriptApi, reviewScriptApi } from '@/modules/create/drama/pilot/api/scriptApi'
import type { GenerateScriptData, ReviewScriptData } from '@/modules/create/drama/pilot/api/scriptApi'

/**
 * 步骤4：剧本生成 + 校验/修改（确认门 = 用户确认后才落库）
 * 生成 → 展示 script/summary → 可 AI 校验 / 按意见修改 / 重新生成 → 确认后落库并进入下一步。
 */
export default function StepScript() {
  const { token } = antdTheme.useToken()
  const isMobile = useIsMobile()
  const {
    currentStep, gotoStep, nextStep,
    projectId, topic, script, summary,
    textModel, agentType, skills, subStyle, artStyle, genre, creationMode,
    setOption, setScriptResult,
  } = usePilotStore()

  const [generating, setGenerating] = useState(false)
  const [reviewing, setReviewing] = useState(false)
  const [modifying, setModifying] = useState(false)
  const [saving, setSaving] = useState(false)
  // AI 校验报告弹窗
  const [reportOpen, setReportOpen] = useState(false)
  const [reviewReport, setReviewReport] = useState('')
  // 按意见修改弹窗
  const [modifyOpen, setModifyOpen] = useState(false)
  const [requirement, setRequirement] = useState('')

  const requireProjectId = (): string => {
    if (!projectId) {
      message.error('项目未创建，请先完成步骤0')
      throw new Error('projectId 为空')
    }
    return projectId
  }

  /** 生成剧本（与重新生成共用） */
  const handleGenerate = async () => {
    if (!topic.trim()) {
      message.warning('请输入话题或故事梗概')
      return
    }
    setOption('topic', topic.trim())
    setGenerating(true)
    try {
      const pid = requireProjectId()
      console.log('[pilot-step-4] 生成剧本, topic:', topic, 'model:', textModel)
      const data = await runTask<GenerateScriptData>({
        type: 'script-generate',
        // 条目名/模型/提示词与 PC 同口径（任务面板两端长得一样，2026-11-07）
        name: `生成剧本: ${topic.trim()}`,
        modelVariant: textModel,
        prompt: topic.trim(),
        submit: () => generateScriptApi({
          topic: topic.trim(),
          model: textModel,
          agentType,
          skills,
          subStyle,
          artStyle,
          genre,
          creationMode,
          projectId: pid,
          async: true,
        }),
      })
      if (!data?.script) throw new Error('生成结果缺少剧本内容')
      console.log('[pilot-step-4] 剧本生成完成, 长度:', data.script.length)
      setScriptResult(data.script, data.summary ?? '')
      message.success('剧本生成完成')
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      console.error('[pilot-step-4] 生成剧本失败:', msg)
      message.error(`生成剧本失败：${msg}`)
    } finally {
      setGenerating(false)
    }
  }

  /** AI 校验：mode=review 出报告 */
  const handleReview = async () => {
    if (!script) return
    setReviewing(true)
    try {
      const pid = requireProjectId()
      console.log('[pilot-step-4] AI 校验剧本')
      const data = await runTask<ReviewScriptData>({
        type: 'script-review',
        name: '校验审阅剧本',
        modelVariant: textModel,
        prompt: summary?.substring(0, 200),
        submit: () => reviewScriptApi({
          mode: 'review',
          script,
          summary,
          creationMode,
          model: textModel,
          projectId: pid,
          async: true,
        }),
      })
      setReviewReport(data?.report ?? '（后端未返回报告）')
      setReportOpen(true)
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      console.error('[pilot-step-4] 剧本校验失败:', msg)
      message.error(`剧本校验失败：${msg}`)
    } finally {
      setReviewing(false)
    }
  }

  /** 按意见修改：mode=modify 返回新剧本 */
  const handleModify = async () => {
    if (!requirement.trim()) {
      message.warning('请输入修改要求')
      return
    }
    setModifying(true)
    try {
      const pid = requireProjectId()
      console.log('[pilot-step-4] 按意见修改剧本, requirement:', requirement)
      const data = await runTask<ReviewScriptData>({
        type: 'script-review',
        name: '修改剧本',
        modelVariant: textModel,
        prompt: requirement.trim(),
        submit: () => reviewScriptApi({
          mode: 'modify',
          script,
          summary,
          requirement: requirement.trim(),
          creationMode,
          model: textModel,
          projectId: pid,
          async: true,
        }),
      })
      if (!data?.script) throw new Error('修改结果缺少剧本内容')
      setScriptResult(data.script, data.summary ?? summary)
      setModifyOpen(false)
      setRequirement('')
      message.success('剧本已按意见修改')
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      console.error('[pilot-step-4] 修改剧本失败:', msg)
      message.error(`修改剧本失败：${msg}`)
    } finally {
      setModifying(false)
    }
  }

  /** 确认门：保存剧本资产行 + 分集数据（topic/summary）后才允许进入下一步 */
  const handleConfirm = async () => {
    setSaving(true)
    try {
      console.log('[pilot-step-4] 确认剧本, 开始落库')
      // 落库由 nextStep → persistForStep(4)=saveScriptAsset+saveEpisodeData 统一完成
      await nextStep()
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      console.error('[pilot-step-4] 保存剧本失败:', msg)
      message.error(`保存失败：${msg}`)
    } finally {
      setSaving(false)
    }
  }

  return (
    <div>
      <Typography.Title level={5}>剧本生成</Typography.Title>
      <Typography.Paragraph type="secondary">输入话题或故事梗概，AI 会按已选的模式/类型/风格生成完整剧本与故事梗概。</Typography.Paragraph>
      <Space direction="vertical" style={{ width: '100%' }} size={16}>
        <Input.TextArea
          placeholder="输入话题或故事梗概"
          value={topic}
          onChange={(e) => setOption('topic', e.target.value)}
          rows={3}
          style={{ maxWidth: 640 }}
        />
        <Space wrap>
          <ModelSelect kind="text" value={textModel} onChange={(id) => setOption('textModel', id)} disabled={generating} />
          {currentStep > 0 && <Button onClick={() => gotoStep(currentStep - 1)}>上一步</Button>}
          <Button type="primary" loading={generating} onClick={handleGenerate}>
            {script ? '重新生成' : '生成剧本'}
          </Button>
        </Space>

        {script && (
          <>
            <div>
              <Typography.Title level={5}>剧本内容</Typography.Title>
              <pre style={{ maxHeight: 360, overflow: 'auto', background: token.colorFillTertiary, padding: 12, borderRadius: 8, whiteSpace: 'pre-wrap' }}>{script}</pre>
            </div>
            {summary && (
              <div>
                <Typography.Title level={5}>故事梗概</Typography.Title>
                <Typography.Paragraph style={{ maxWidth: 640 }}>{summary}</Typography.Paragraph>
              </div>
            )}
            <Space wrap>
              <Button loading={reviewing} onClick={handleReview}>AI 校验</Button>
              <Button onClick={() => setModifyOpen(true)}>按意见修改</Button>
              <Button type="primary" loading={saving} onClick={handleConfirm}>确认并保存</Button>
            </Space>
          </>
        )}
      </Space>

      {/* AI 校验报告弹窗 */}
      <Modal open={reportOpen} title="剧本校验报告" onCancel={() => setReportOpen(false)} footer={null} width={isMobile ? '100%' : 720}>
        <pre style={{ maxHeight: 480, overflow: 'auto', background: token.colorFillTertiary, padding: 12, borderRadius: 8, whiteSpace: 'pre-wrap' }}>{reviewReport}</pre>
      </Modal>

      {/* 按意见修改弹窗 */}
      <Modal
        open={modifyOpen}
        title="按意见修改"
        onCancel={() => setModifyOpen(false)}
        onOk={handleModify}
        okText="提交修改"
        confirmLoading={modifying}
        width={isMobile ? '100%' : 560}
      >
        <Typography.Paragraph type="secondary">描述希望如何修改剧本（如：加快前3集节奏、强化反派动机），AI 会返回修改后的完整剧本。</Typography.Paragraph>
        <Input.TextArea
          placeholder="输入修改要求"
          value={requirement}
          onChange={(e) => setRequirement(e.target.value)}
          rows={4}
        />
      </Modal>
    </div>
  )
}
