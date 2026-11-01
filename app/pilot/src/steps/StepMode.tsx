import { Button, Radio, Space, Typography } from 'antd'
import { usePilotStore } from '@/persistence/projectStore'
import type { CreationMode } from '@/persistence/projectStore'

/** 创作模式选项（与 creator ScriptInput.tsx 的三选一一致） */
const MODE_OPTIONS: { value: CreationMode; label: string; hint: string }[] = [
  { value: 'drama', label: '付费短剧', hint: '强钩子强反转，单集 1-2 分钟，追求付费点转化' },
  { value: 'story', label: '故事短片', hint: '完整叙事闭环，节奏舒缓，注重情绪表达' },
  { value: 'mood', label: '氛围情绪短片', hint: '以画面与氛围为主，弱剧情，适合 MV/情绪向内容' },
]

/**
 * 步骤1：创作模式
 * 选择即确认，选中任意项即可进入下一步。
 */
export default function StepMode() {
  const { currentStep, gotoStep, markStepDone, creationMode, setOption } = usePilotStore()

  const handleNext = () => {
    console.log('[pilot-step-1] 确认创作模式:', creationMode)
    markStepDone(currentStep)
    gotoStep(currentStep + 1)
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
        <Button type="primary" onClick={handleNext}>下一步</Button>
      </Space>
    </div>
  )
}
