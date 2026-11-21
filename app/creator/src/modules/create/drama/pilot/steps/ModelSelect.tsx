import { Select, Space, Tag } from 'antd'
import { usePilotStore } from '@/modules/create/drama/pilot/persistence/projectStore'
import type { ModelInfo } from '@/modules/create/drama/pilot/contracts/types'
import { supportsFirstFrameVideo } from '@/shared/utils/videoModelCapability';

/**
 * 步骤级模型选择器：每一步可选对应类型（文本/图片/视频）的生成模型。
 * 数据源为 GET /models 注册表缓存（store.models），能力标签辅助决策：
 * 推荐(recommended)/深度思考(reasoning)/参考图(reference_image)/IR(context_ir)/首帧(first_frame)。
 */
export default function ModelSelect(props: {
  kind: 'text' | 'image' | 'video'
  value: string
  onChange: (id: string) => void
  disabled?: boolean
}) {
  const models = usePilotStore((s) => s.models[props.kind])
  const list = (models ?? []).filter((m) => m.enabled !== false)

  const capabilityTags = (m: ModelInfo) => (
    <>
      {m.recommended && <Tag color="gold">推荐</Tag>}
      {m.reasoning && <Tag color="geekblue">深度思考</Tag>}
      {props.kind === 'video' && m.supports?.reference_image && <Tag color="blue">参考图</Tag>}
      {props.kind === 'video' && m.supports?.context_ir && <Tag color="purple">IR</Tag>}
      {props.kind === 'video' && supportsFirstFrameVideo(m.supports) && <Tag>首帧</Tag>}
    </>
  )

  return (
    <Space wrap>
      {/* 「文本/图片/视频模型」前置标签已按用户要求去掉（placeholder 自带提示） */}
      <Select
        className="pilot-model-select"
        style={{ minWidth: 220 }}
        showSearch
        value={props.value || undefined}
        placeholder={`选择${props.kind === 'text' ? '文本' : props.kind === 'image' ? '图片' : '视频'}模型`}
        disabled={props.disabled}
        onChange={props.onChange}
        options={list.map((m) => ({ value: m.id, label: m.name }))}
        optionRender={(opt) => {
          const m = list.find((x) => x.id === opt.value)
          return (
            <Space>
              <span>{opt.label}</span>
              {m && capabilityTags(m)}
            </Space>
          )
        }}
      />
    </Space>
  )
}
