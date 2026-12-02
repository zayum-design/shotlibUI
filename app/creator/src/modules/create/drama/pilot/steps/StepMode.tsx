import { useState } from 'react'
import { Button, Radio, Space, Typography, message } from 'antd'
import { usePilotStore } from '@/modules/create/drama/pilot/persistence/projectStore'
import type { CreationMode } from '@/modules/create/drama/pilot/persistence/projectStore'

/** 创作模式选项（名称与 creator 的 workflow/utils/creationModes.ts 同一口径；hint 是 pilot 自己的操作提示）
 *  2026-11-29 三种模式的系统提示词完全隔离：story=电影叙事、mood=氛围影像（id 不变） */
const MODE_OPTIONS: { value: CreationMode; label: string; hint: string }[] = [
  { value: 'drama', label: '付费短剧', hint: '强钩子强反转，单集 1-2 分钟，追求付费点转化' },
  { value: 'story', label: '电影叙事', hint: '画面先于语言，一集是影片的一个段落（约 3-5 分钟）' },
  { value: 'mood', label: '氛围影像', hint: '以光、材质、运动与声音承载情绪，默认无对白' },
]

/**
 * 步骤1：创作模式
 * 选择即确认，选中任意项即可进入下一步。
 */
export default function StepMode() {
  const { currentStep, gotoStep, nextStep, creationMode, setOption } = usePilotStore()
  const [saving, setSaving] = useState(false)

  /** 下一步前及时落库（persistForStep(1)=saveProjectData，选项类字段全量保存） */
  const handleNext = async () => {
    console.log('[pilot-step-1] 确认创作模式:', creationMode)
    setSaving(true)
    try {
      await nextStep()
    } catch (e) {
      message.error(`保存失败：${e instanceof Error ? e.message : String(e)}`)
    } finally {
      setSaving(false)
    }
  }

  return (
    <div>
      <Typography.Title level={5}>创作模式</Typography.Title>
      <Typography.Paragraph type="secondary">选择作品的定位，决定剧本生成时的叙事节奏与结构模板。</Typography.Paragraph>
      <Radio.Group
        value={creationMode}
        onChange={(e) => {
          console.log('[pilot-step-1] 切换创作模式:', e.target.value)
          setOption('creationMode', e.target.value as CreationMode)
        }}
        style={{ display: 'flex', flexDirection: 'column', gap: 12 }}
      >
        {MODE_OPTIONS.map((opt) => (
          <Radio key={opt.value} value={opt.value}>
            <Typography.Text strong>{opt.label}</Typography.Text>
            <Typography.Text type="secondary" style={{ marginLeft: 8 }}>{opt.hint}</Typography.Text>
          </Radio>
        ))}
      </Radio.Group>
      <Space style={{ marginTop: 24 }}>
        {currentStep > 0 && <Button onClick={() => gotoStep(currentStep - 1)}>上一步</Button>}
        <Button type="primary" loading={saving} onClick={handleNext}>下一步</Button>
      </Space>
    </div>
  )
}
