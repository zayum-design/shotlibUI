import { useState } from 'react'
import { Button, Card, Collapse, List, message, Space, Tag, Typography } from 'antd'
import type { Episode } from '@/modules/create/drama/pilot/contracts/types'
import { usePilotStore } from '@/modules/create/drama/pilot/persistence/projectStore'
import { runTask } from '@/modules/create/drama/pilot/tasks/taskStore'
import ModelSelect from './ModelSelect'
import { VisualPromptEditor } from '@/shared/components/ui/VisualPromptEditor'
import { normalizePromptMarkers } from './pilotPromptUtils'
import { generateEpisodesApi } from '@/modules/create/drama/pilot/api/episodeApi'
import type { GenerateEpisodesData } from '@/modules/create/drama/pilot/api/episodeApi'
import { buildPilotEpisodeAssetPayloads } from '@/modules/create/drama/pilot/utils/assetPayload'
import { mergeBatchEpisodes, pickBeatsPerBatch, splitScriptByBeats } from '@/modules/create/drama/workflow/utils/episodeBatching'
import { buildEpisodeOutlineText } from '@/modules/create/drama/workflow/utils/episodeOutline'

/**
 * 步骤11：片段分解（整集 episodes 生成 → 逐个 Card 展示 → 确认门落库）
 * 确认门：「确认并保存」→ nextStep（片段数组 saveEpisodeData + 模型选择 saveProjectData）
 *
 * ⚠️ 2026-11-15 起改为**分批生成**（与 creator 同源）：
 * 恢复「第 1-4 集」节奏后一集有 24-36 个 15 秒片段，整集一次调用 =
 * 15 万-23 万 tokens（32k 输出预算的模型必炸）+ 单次调用逼近 300 秒静默断流线。
 */
export default function StepEpisodes() {
  const {
    currentStep, gotoStep, nextStep,
    script, characters, scenes, props, textModel, episodeMaxDuration, currentEpisodeNumber,
    creationMode, agentType, subStyle, artStyle, projectId, models, aspectRatio, genre,
    episodeOutlines,
    episodes, setEpisodes, setOption,
  } = usePilotStore()
  const [generating, setGenerating] = useState(false)
  const [saving, setSaving] = useState(false)

  console.log('[pilot-step-11] 片段分解, 已有片段数:', episodes.length)

  /** 开始片段分解：按剧本节拍分批生成 → 合并（async 恒 true，任务系统轮询 jobId） */
  const startGenerate = async () => {
    if (!script) {
      message.warning('缺少剧本，请先完成剧本生成')
      return
    }
    setGenerating(true)
    try {
      // 资产载荷过滤（后端 DTO 是强类型 + forbidNonWhitelisted ⇒ 多传一个字段就 400）
      const { filteredCharacters, filteredScenes, filteredProps } =
        buildPilotEpisodeAssetPayloads(characters, scenes, props, currentEpisodeNumber)
      // 事件分桶（事件密度防火墙：防提前表演未来情节）
      const episodeOutline = buildEpisodeOutlineText(episodeOutlines, currentEpisodeNumber)
      // 分批（按剧本节拍切；场头部与形象照描述处理见 workflow/utils/episodeBatching）
      // 每批拍数按模型真实「正文预算」算（后端 /models 下发 outputTokenBudget，与 PC 同源）
      const textModelBudget = models.text.find((m) => m.id === textModel)?.outputTokenBudget
      const beatsPerBatch = pickBeatsPerBatch(textModelBudget)
      const batches = splitScriptByBeats(script, beatsPerBatch)
      console.log(
        '[pilot-step-11] 分批生成:',
        batches.length, '批 × ≤' + beatsPerBatch, '拍',
        '节拍', batches[0]?.from, '-', batches[batches.length - 1]?.to,
        '| 模型', textModel, '正文预算', textModelBudget ?? '未知(按默认3拍)',
        '| 角色', filteredCharacters.length, '场景', filteredScenes.length, '道具', filteredProps.length,
      )

      const batchResults: any[][] = []
      let prevBatchEnding = ''
      for (let bi = 0; bi < batches.length; bi++) {
        const batch = batches[bi]
        const data = await runTask<GenerateEpisodesData>({
          type: 'episode-generate',
          // 条目名/模型/提示词与 PC 同口径（任务面板两端长得一样，2026-11-07）
          // 分批时带上批号，便于在任务面板分辨哪一批
          name: batches.length > 1 ? `生成片段（第${bi + 1}/${batches.length}批）` : '生成片段',
          modelVariant: textModel,
          prompt: script?.substring(0, 200),
          submit: () =>
            generateEpisodesApi({
              script: batch.text,
              characters: filteredCharacters,
              scenes: filteredScenes,
              props: filteredProps,
              model: textModel,
              episodeNumber: currentEpisodeNumber,
              maxEpisodeDuration: episodeMaxDuration,
              creationMode,
              // 剧本类型（项目级）：注入片段分解题材指引块，不同题材 → 不同分镜
              genre,
              agentType,
              subStyle,
              artStyle,
              // 项目画幅：与 StepVideo 提交视频用的是同一个 store 值 → 分镜与成片画幅必然一致
              aspectRatio,
              // 分批锚点：第 2 批起用「上一批末片段收尾」承接，避免批次边界画面断裂
              batchIndex: bi,
              prevBatchEnding,
              projectId: projectId ?? undefined,
              async: true,
            }),
        })
        const list = (data?.episodes ?? []) as any[]
        batchResults.push(list)
        const lastEp = list[list.length - 1]
        prevBatchEnding = (lastEp?.lastFramePrompt || lastEp?.description || '') as string
        console.log(`[pilot-step-11] 第 ${bi + 1}/${batches.length} 批完成, 本批片段数:`, list.length)
      }

      // 合并各批并把 index 重排为 0..N-1（+ 重写 title 序号前缀，模型按批内编号会重复）
      const merged = mergeBatchEpisodes(batchResults)
      // 补默认值：id/model/视频参数缺省值 + shots 元素 id（契约 §8 生成产物字段可能缺失）
      const eps: Episode[] = (merged ?? []).map((ep: any, i: number) => ({
        ...ep,
        id: ep.id || crypto.randomUUID(),
        model: ep.model || models.video[0]?.id || '',
        videoGenerationMode: ep.videoGenerationMode || 'reference_image',
        videoResolution: ep.videoResolution || '480p',
        videoDuration: ep.videoDuration || episodeMaxDuration,
        index: i,
        shots: (ep.shots ?? []).map((s: any) => ({ ...s, id: s.id || crypto.randomUUID() })),
      }))
      setEpisodes(eps)
      message.success(`片段分解完成，共 ${eps.length} 个片段（${batches.length} 批）`)
      console.log('[pilot-step-11] 片段分解完成, 片段数:', eps.length, '批数:', batches.length)
    } catch (e) {
      message.error(`片段分解失败：${e instanceof Error ? e.message : String(e)}`)
    } finally {
      setGenerating(false)
    }
  }

  /** 确认门：片段数组 + 模型选择落库（persistForStep(11)=saveEpisodeData+saveProjectData）后进入下一步 */
  const confirmSave = async () => {
    if (episodes.length === 0) {
      message.warning('暂无片段可保存')
      return
    }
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
      <Typography.Title level={5}>步骤 11 · 片段分解</Typography.Title>
      <Space style={{ marginBottom: 16 }} wrap>
        <ModelSelect kind="text" value={textModel} onChange={(id) => setOption('textModel', id)} disabled={generating} />
        <Button type="primary" loading={generating} onClick={startGenerate}>
          {episodes.length > 0 ? '重新分解' : '开始片段分解'}
        </Button>
        {episodes.length > 0 && (
          <Button type="primary" loading={saving} onClick={confirmSave}>确认并保存</Button>
        )}
        <Button onClick={() => gotoStep(currentStep - 1)}>上一步</Button>
      </Space>

      {episodes.length > 0 && (
        <List
          grid={{ gutter: 16, column: 1 }}
          dataSource={episodes}
          renderItem={(ep, i) => (
            <List.Item key={ep.id || i}>
              <Card
                title={<Space>{`片段 ${i + 1} · ${ep.title}`}{ep.deleted && <Tag color="red">已删除</Tag>}</Space>}
                size="small"
              >
                <Typography.Paragraph type="secondary" style={{ marginBottom: 8 }}>
                  {ep.description}
                </Typography.Paragraph>
                <Space style={{ marginBottom: 8 }} wrap>
                  <Tag color="blue">分镜 {ep.shots?.length ?? 0} 个</Tag>
                  <Tag>时长 {ep.videoDuration ?? episodeMaxDuration}s</Tag>
                  <Tag>{ep.videoResolution || '480p'}</Tag>
                  <Tag>{ep.videoGenerationMode === 'reference_image' ? '参考图模式' : '首尾帧模式'}</Tag>
                </Space>
                <Collapse
                  ghost
                  items={[
                    {
                      key: 'prompt',
                      label: '视频提示词（点击展开）',
                      children: (
                        // 复用 creator VisualPromptEditor 只读渲染（pilot 模板标记先归一化为其原生形态）
                        <VisualPromptEditor
                          value={normalizePromptMarkers(ep.videoPrompt ?? '')}
                          onChange={() => {}}
                          characters={characters}
                          scenes={scenes}
                          readOnly
                        />
                      ),
                    },
                  ]}
                />
              </Card>
            </List.Item>
          )}
        />
      )}
    </div>
  )
}
