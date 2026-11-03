import { useEffect, useState } from 'react'
import { Button, Select, Space, Typography, message } from 'antd'
import { usePilotStore } from '@/modules/create/drama/pilot/persistence/projectStore'
import { getGenresApi } from '@/modules/create/drama/pilot/api/scriptApi'
import type { GenreItem } from '@/modules/create/drama/pilot/api/scriptApi'

/**
 * 步骤2：剧本类型
 * 从后端加载剧本类型列表，选中后才能进入下一步。存值为 id ?? name。
 */
export default function StepGenre() {
  const { currentStep, gotoStep, nextStep, genre, setOption } = usePilotStore()
  const [genres, setGenres] = useState<GenreItem[]>([])
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    console.log('[pilot-step-2] 加载剧本类型列表')
    getGenresApi()
      .then((res) => setGenres(res.data?.items ?? []))
      .catch((e) => {
        console.error('[pilot-step-2] 加载剧本类型失败:', e)
        message.error('加载剧本类型失败，请稍后重试')
      })
      .finally(() => setLoading(false))
  }, [])

  /** 下一步前及时落库（persistForStep(2)=saveProjectData） */
  const handleNext = async () => {
    console.log('[pilot-step-2] 确认剧本类型:', genre)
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
      <Typography.Title level={5}>剧本类型</Typography.Title>
      <Typography.Paragraph type="secondary">选择剧本类型，生成时会注入对应类型的叙事规范与爽点模板。</Typography.Paragraph>
      <Select
        placeholder="剧本类型"
        loading={loading}
        value={genre || undefined}
        style={{ width: 320 }}
        options={genres.map((g) => ({ label: g.name, value: g.id ?? g.name }))}
        onChange={(v) => {
          console.log('[pilot-step-2] 选择剧本类型:', v)
          setOption('genre', v)
        }}
      />
      <Space style={{ marginTop: 24, display: 'flex' }}>
        {currentStep > 0 && <Button onClick={() => gotoStep(currentStep - 1)}>上一步</Button>}
        <Button type="primary" loading={saving} disabled={!genre} onClick={handleNext}>下一步</Button>
      </Space>
    </div>
  )
}
