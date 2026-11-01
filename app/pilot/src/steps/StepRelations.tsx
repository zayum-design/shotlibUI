import { useState } from 'react'
import { Button, Card, Empty, Input, message, Space, Typography } from 'antd'
import { EditOutlined, SaveOutlined } from '@ant-design/icons'
import { usePilotStore } from '@/persistence/projectStore'

/** 关系网判空：null/空数组/无 relationships 字段的空对象/relationships 为空数组 均视为空 */
function isEmptyNetwork(v: unknown): boolean {
  if (!v) return true
  if (Array.isArray(v)) return v.length === 0
  if (typeof v === 'object') {
    const o = v as Record<string, unknown>
    if (Array.isArray(o.relationships)) return o.relationships.length === 0
    return Object.keys(o).length === 0
  }
  return false
}

/**
 * 步骤9：关系网确认（剧本分解产出 → 展示/JSON 编辑 → 确认落库）
 * 确认门：编辑校验通过 + 「确认保存」→ saveProjectData → markStepDone(9) → gotoStep(10)
 */
export default function StepRelations() {
  const { currentStep, gotoStep, markStepDone, relationshipNetwork, setOption, saveProjectData } = usePilotStore()
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState('')
  const [saving, setSaving] = useState(false)

  const empty = isEmptyNetwork(relationshipNetwork)
  console.log('[pilot-step-9] 关系网确认, 是否为空:', empty)

  const startEdit = () => {
    setDraft(JSON.stringify(relationshipNetwork, null, 2))
    setEditing(true)
  }

  const saveEdit = () => {
    try {
      const parsed: unknown = JSON.parse(draft)
      setOption('relationshipNetwork', parsed)
      setEditing(false)
      message.success('关系网已更新')
      console.log('[pilot-step-9] 关系网 JSON 编辑保存成功')
    } catch {
      message.error('JSON 格式非法，请检查后再保存')
    }
  }

  const confirm = async () => {
    setSaving(true)
    try {
      await saveProjectData()
      markStepDone(9)
      gotoStep(10)
    } catch (e) {
      message.error(`保存失败：${e instanceof Error ? e.message : String(e)}`)
    } finally {
      setSaving(false)
    }
  }

  return (
    <div>
      <Typography.Title level={5}>步骤 9 · 关系网确认</Typography.Title>
      {empty ? (
        <Empty description="剧本分解未产出关系网，可直接跳过本步骤">
          <Button type="primary" onClick={() => { markStepDone(9); gotoStep(10) }}>
            跳过，下一步
          </Button>
        </Empty>
      ) : (
        <Card
          title="角色关系网（JSON）"
          extra={
            editing ? (
              <Space>
                <Button size="small" icon={<SaveOutlined />} type="primary" onClick={saveEdit}>保存编辑</Button>
                <Button size="small" onClick={() => setEditing(false)}>取消</Button>
              </Space>
            ) : (
              <Button size="small" icon={<EditOutlined />} onClick={startEdit}>编辑</Button>
            )
          }
        >
          {editing ? (
            <Input.TextArea
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              rows={18}
              style={{ fontFamily: 'monospace' }}
            />
          ) : (
            <Typography.Paragraph>
              <pre style={{ maxHeight: 480, overflow: 'auto', background: '#f6f8fa', padding: 12, borderRadius: 8, margin: 0 }}>
                {JSON.stringify(relationshipNetwork, null, 2)}
              </pre>
            </Typography.Paragraph>
          )}
        </Card>
      )}
      <Space style={{ marginTop: 16 }}>
        <Button onClick={() => gotoStep(currentStep - 1)}>上一步</Button>
        {!empty && (
          <Button type="primary" loading={saving} onClick={confirm}>确认保存</Button>
        )}
      </Space>
    </div>
  )
}
