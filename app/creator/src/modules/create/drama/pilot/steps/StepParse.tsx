import { useState } from 'react'
import { Button, Collapse, Space, Typography, message, Row, Col, theme as antdTheme } from 'antd'
import { usePilotStore } from '@/modules/create/drama/pilot/persistence/projectStore'
import { runTask } from '@/modules/create/drama/pilot/tasks/taskStore'
import ModelSelect from './ModelSelect'
import { parseScriptApi } from '@/modules/create/drama/pilot/api/scriptApi'
import type { ParseScriptData } from '@/modules/create/drama/pilot/api/scriptApi'
import type { Character, Prop, Scene } from '@/modules/create/drama/pilot/contracts/types'
import type { EpisodeOutline } from '@/modules/create/drama/workflow/utils/episodeOutline'

/**
 * 步骤5：剧本分解（确认门 = 结果确认后才落库）
 * 解析出角色/场景/道具/故事背景/关系网 → 补 id → 展示统计与清单 → 确认后 assets/bulk + 项目数据落库。
 */
export default function StepParse() {
  const { token } = antdTheme.useToken()
  const {
    currentStep, gotoStep, nextStep,
    projectId, script, characters, scenes, props, era, relationshipNetwork, textModel, agentType, subStyle, artStyle,
    creationMode, genre,
    setParseResult, setOption,
  } = usePilotStore()

  const [parsing, setParsing] = useState(false)
  const [saving, setSaving] = useState(false)
  const hasResult = characters.length > 0

  /**
   * 解析产出的实体 id **统一替换为 UUID**（与 creator 同口径）。
   *
   * 为什么必须替换而不是「缺了才补」：
   * ① 后端 `creator_drama_project_assets.id` 是 `@IsUUID()` ⇒ LLM 返回的
   *    `char-xxx` / `scene-xxx` 会让步骤 5-8 的落库**直接 400**；
   * ② 替换后必须同步改写关系网里的角色 id 引用，否则关系网指向已失效的 id ⇒ 关系网空。
   *
   * @param charIdMap 老 id → 新 UUID 的映射（关系网改写要用，与本函数产出严格同源）
   */
  function ensureId<T extends { id?: string }>(
    list: T[] | undefined,
    charIdMap?: Map<string, string>,
  ): (T & { id: string })[] {
    return (list ?? []).map((item) => {
      const newId = crypto.randomUUID()
      if (charIdMap && item?.id) charIdMap.set(item.id, newId)
      return { ...item, id: newId }
    })
  }

  /** 关系网角色 id 引用改写：老 id（char-xxx）→ 新 UUID（映射表必须与 ensureId 同源） */
  function remapRelationshipNetwork(network: any, charIdMap: Map<string, string>) {
    if (!network?.relationships) return network ?? null
    return {
      ...network,
      relationships: network.relationships.map((rel: any) => ({
        ...rel,
        fromCharacterId: charIdMap.get(rel.fromCharacterId) || rel.fromCharacterId,
        toCharacterId: charIdMap.get(rel.toCharacterId) || rel.toCharacterId,
      })),
    }
  }

  const handleParse = async () => {
    if (!script) {
      message.warning('请先完成剧本生成')
      return
    }
    if (!projectId) {
      message.error('项目未创建，请先完成步骤0')
      return
    }
    setParsing(true)
    try {
      console.log('[pilot-step-5] 开始剧本分解, scriptLen:', script.length)
      const data = await runTask<ParseScriptData>({
        type: 'script-parse',
        // 条目名/模型/提示词与 PC 同口径（任务面板两端长得一样，2026-11-07）
        name: '解析剧本',
        modelVariant: textModel,
        prompt: script?.substring(0, 200),
        submit: () => parseScriptApi({
          script,
          model: textModel,
          // 续集解析的年龄基线：当前已有角色清单（首集为空数组）
          previousCharacters: characters.map((c) => ({ name: c.name, age: c.age !== undefined ? String(c.age) : undefined })),
          agentType,
          subStyle,
          artStyle,
          // 创作模式 + 剧本类型（项目级）：注入解析提示词的剧集结构叠加层与题材指引块
          creationMode,
          genre,
          projectId,
          async: true,
        }),
      })
      // 角色 id 映射表（老 id → 新 UUID）：角色与关系网必须用同一份，否则关系网引用失效
      const charIdMap = new Map<string, string>()
      const parsed = {
        characters: ensureId(data?.characters, charIdMap) as Character[],
        scenes: ensureId(data?.scenes) as Scene[],
        props: ensureId(data?.props) as Prop[],
        era: data?.era ?? null,
        // 关系网里的角色 id 引用同步改写（老 id → 新 UUID），否则关系网指向已失效 id
        relationshipNetwork: remapRelationshipNetwork(data?.relationshipNetwork, charIdMap),
        // 分集纲要（事件分桶）：注入片段分解提示词 = 事件密度防火墙
        // （本集可演事件 / 留待后续集 / 连暗示都不允许）——此前 pilot 直接丢弃 ⇒ 防火墙失效
        episodeOutlines: (Array.isArray(data?.episodeOutlines) ? data!.episodeOutlines : []) as EpisodeOutline[],
      }
      console.log('[pilot-step-5] 分解完成:', {
        characters: parsed.characters.length,
        scenes: parsed.scenes.length,
        props: parsed.props.length,
        hasEra: !!parsed.era,
        hasNetwork: !!parsed.relationshipNetwork,
        outlines: parsed.episodeOutlines.length,
      })
      setParseResult(parsed)
      message.success('剧本分解完成')
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      console.error('[pilot-step-5] 剧本分解失败:', msg)
      message.error(`剧本分解失败：${msg}`)
    } finally {
      setParsing(false)
    }
  }

  /** 确认门：角色/场景/道具 assets/bulk + era/关系网进项目数据，完成后进入下一步 */
  const handleConfirm = async () => {
    setSaving(true)
    try {
      console.log('[pilot-step-5] 确认分解结果, 开始落库')
      // 落库由 nextStep → persistForStep(5)=saveAssets+saveProjectData 统一完成
      await nextStep()
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      console.error('[pilot-step-5] 保存分解结果失败:', msg)
      message.error(`保存失败：${msg}`)
    } finally {
      setSaving(false)
    }
  }

  const collapseItems = [
    {
      key: 'characters',
      label: `角色（${characters.length}）`,
      children: characters.map((c) => (
        <div key={c.id} style={{ marginBottom: 8 }}>
          <Typography.Text strong>{c.name}</Typography.Text>
          <Typography.Paragraph type="secondary" style={{ marginBottom: 0 }}>{c.description}</Typography.Paragraph>
        </div>
      )),
    },
    {
      key: 'scenes',
      label: `场景（${scenes.length}）`,
      children: scenes.map((s) => (
        <div key={s.id} style={{ marginBottom: 8 }}>
          <Typography.Text strong>{s.name}</Typography.Text>
          <Typography.Paragraph type="secondary" style={{ marginBottom: 0 }}>{s.description}</Typography.Paragraph>
        </div>
      )),
    },
    {
      key: 'props',
      label: `道具（${props.length}）`,
      children: props.length === 0
        ? <Typography.Text type="secondary">（无道具）</Typography.Text>
        : props.map((p) => (
            <div key={p.id} style={{ marginBottom: 8 }}>
              <Typography.Text strong>{p.name}</Typography.Text>
              <Typography.Paragraph type="secondary" style={{ marginBottom: 0 }}>{p.description}</Typography.Paragraph>
            </div>
          )),
    },
  ]

  return (
    <div>
      <Typography.Title level={5}>剧本分解</Typography.Title>
      <Typography.Paragraph type="secondary">把剧本解析为角色、场景、道具、故事背景与关系网，作为后续所有生成链路的输入。</Typography.Paragraph>
      <Space direction="vertical" style={{ width: '100%' }} size={16}>
        <Space wrap>
          <ModelSelect kind="text" value={textModel} onChange={(id) => setOption('textModel', id)} disabled={parsing} />
          {currentStep > 0 && <Button onClick={() => gotoStep(currentStep - 1)}>上一步</Button>}
          <Button type="primary" loading={parsing} onClick={handleParse}>
            {hasResult ? '重新分解' : '开始分解'}
          </Button>
        </Space>

        {hasResult && (
          <>
            {/* 统计数字与文字统一 12px 弱化色（Statistic 默认字号过大） */}
            <Row gutter={16} style={{ marginBottom: 12 }}>
              {([
                ['角色', characters.length],
                ['场景', scenes.length],
                ['道具', props.length],
                ['故事背景', era?.name ?? '未识别'],
                ['关系网', relationshipNetwork ? '已生成' : '无'],
              ] as const).map(([label, value]) => (
                <Col key={label}>
                  <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                    {label} <Typography.Text style={{ fontSize: 12, color: token.colorText }}>{value}</Typography.Text>
                  </Typography.Text>
                </Col>
              ))}
            </Row>
            <Collapse items={collapseItems} defaultActiveKey={['characters']} />
            <Space>
              <Button type="primary" loading={saving} onClick={handleConfirm}>确认并保存</Button>
            </Space>
          </>
        )}
      </Space>
    </div>
  )
}
