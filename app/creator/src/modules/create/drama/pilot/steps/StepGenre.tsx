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
  const { currentStep, gotoStep, nextStep, genre, setOption, creationMode } = usePilotStore()
  const [genres, setGenres] = useState<GenreItem[]>([])
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)

  // 2026-11-29 三模式题材库隔离：题材列表按创作模式加载（上一步改了模式再回来时重新拉取）
  useEffect(() => {
    console.log(`[pilot-step-2] 加载剧本类型列表 (mode=${creationMode || 'drama'})`)
    // 取消标志：模式快速切换时，旧请求晚到不得覆盖新模式的题材库
    let cancelled = false
    getGenresApi(creationMode)
      .then((res) => {
        if (!cancelled) setGenres(res.data?.items ?? [])
      })
      .catch((e) => {
        if (cancelled) return
        console.error('[pilot-step-2] 加载剧本类型失败:', e)
        message.error('加载剧本类型失败，请稍后重试')
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [creationMode])

  /** 当前题材是否属于本模式的题材库：列表为空（加载中/失败）时退回「有值即可」的原判定 */
  const genreInList =
    genres.length === 0
      ? !!genre
      : !!genre && genres.some((g) => (g.id ?? g.name) === genre)
  const genreHint =
    creationMode === 'story'
      ? '选择题材，生成时会注入该类型的观影期待、人物原型与视听惯例。'
      : creationMode === 'mood'
        ? '选择题材，生成时会注入该类型的核心情绪、意象库、光线与声音。'
        : '选择剧本类型，生成时会注入对应类型的叙事规范与爽点模板。'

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
      <Typography.Paragraph type="secondary">{genreHint}</Typography.Paragraph>
      <Select
        placeholder="剧本类型"
        loading={loading}
        value={genreInList ? genre : undefined}
        style={{ width: 320 }}
        options={genres.map((g) => ({ label: g.name, value: g.id ?? g.name }))}
        onChange={(v) => {
          console.log('[pilot-step-2] 选择剧本类型:', v)
          setOption('genre', v)
        }}
      />
      <Space style={{ marginTop: 24, display: 'flex' }}>
        {currentStep > 0 && <Button onClick={() => gotoStep(currentStep - 1)}>上一步</Button>}
        <Button type="primary" loading={saving} disabled={!genreInList} onClick={handleNext}>下一步</Button>
      </Space>
    </div>
  )
}
