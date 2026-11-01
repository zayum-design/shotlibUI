import { useState } from 'react'
import { Button, Card, Empty, Form, Input, message, Space, Typography } from 'antd'
import type { Era } from '@/contracts/types'
import { usePilotStore } from '@/persistence/projectStore'

/** 步骤10 故事背景（era）可编辑字段（与契约 §7 era 结构对应） */
type EraFormValues = Pick<Era, 'name' | 'year' | 'location' | 'description' | 'socialBackground' | 'culturalFeatures' | 'visualStyle'>

/**
 * 步骤10：故事背景确认（展示 + 可编辑 → 合并进 era 对象 → 确认落库）
 * 确认门：字段编辑即合并 setOption('era', nextEra)；「确认保存」→ saveProjectData → markStepDone(10) → gotoStep(11)
 */
export default function StepEra() {
  const { currentStep, gotoStep, markStepDone, era, setOption, saveProjectData } = usePilotStore()
  const [saving, setSaving] = useState(false)
  const [form] = Form.useForm<EraFormValues>()

  console.log('[pilot-step-10] 故事背景确认, era 是否为空:', era === null)

  const onValuesChange = (changed: Partial<EraFormValues>) => {
    if (!era) return
    const nextEra: Era = { ...era, ...changed }
    setOption('era', nextEra)
    console.log('[pilot-step-10] era 字段更新:', Object.keys(changed).join(','))
  }

  const confirm = async () => {
    setSaving(true)
    try {
      await saveProjectData()
      markStepDone(10)
      gotoStep(11)
    } catch (e) {
      message.error(`保存失败：${e instanceof Error ? e.message : String(e)}`)
    } finally {
      setSaving(false)
    }
  }

  if (!era) {
    return (
      <div>
        <Typography.Title level={5}>步骤 10 · 故事背景确认</Typography.Title>
        <Empty description="剧本分解未产出故事背景（era），可直接跳过本步骤">
          <Button type="primary" onClick={() => { markStepDone(10); gotoStep(11) }}>
            跳过，下一步
          </Button>
        </Empty>
        <Space style={{ marginTop: 16 }}>
          <Button onClick={() => gotoStep(currentStep - 1)}>上一步</Button>
        </Space>
      </div>
    )
  }

  return (
    <div>
      <Typography.Title level={5}>步骤 10 · 故事背景确认</Typography.Title>
      <Card title="故事背景（可编辑）">
        <Form
          form={form}
          layout="vertical"
          initialValues={{
            name: era.name,
            year: era.year,
            location: era.location,
            description: era.description,
            socialBackground: era.socialBackground,
            culturalFeatures: era.culturalFeatures,
            visualStyle: era.visualStyle,
          }}
          onValuesChange={onValuesChange}
        >
          <Form.Item name="name" label="时代名称"><Input /></Form.Item>
          <Form.Item name="year" label="年份范围"><Input /></Form.Item>
          <Form.Item name="location" label="地理背景"><Input /></Form.Item>
          <Form.Item name="description" label="时代描述"><Input.TextArea rows={3} /></Form.Item>
          <Form.Item name="socialBackground" label="社会背景"><Input.TextArea rows={3} /></Form.Item>
          <Form.Item name="culturalFeatures" label="文化特征"><Input.TextArea rows={3} /></Form.Item>
          <Form.Item name="visualStyle" label="视觉风格提示词"><Input.TextArea rows={3} /></Form.Item>
        </Form>
      </Card>
      <Space style={{ marginTop: 16 }}>
        <Button onClick={() => gotoStep(currentStep - 1)}>上一步</Button>
        <Button type="primary" loading={saving} onClick={confirm}>确认保存</Button>
      </Space>
    </div>
  )
}
