import { Layout, Steps, Button, FloatButton, Card, Typography } from 'antd'
import { UnorderedListOutlined, AppstoreOutlined } from '@ant-design/icons'
import { usePilotStore } from '@/persistence/projectStore'
import { useTaskStore } from '@/tasks/taskStore'
import TaskPanel from '@/tasks/TaskPanel'
import StepProject from './StepProject'
import StepMode from './StepMode'
import StepGenre from './StepGenre'
import StepStyle from './StepStyle'
import StepScript from './StepScript'
import StepParse from './StepParse'
import StepCharacters from './StepCharacters'
import StepScenes from './StepScenes'
import StepProps from './StepProps'
import StepRelations from './StepRelations'
import StepEra from './StepEra'
import StepEpisodes from './StepEpisodes'
import StepVideo from './StepVideo'

/** 步骤定义：0-12 与用户流程一一对应（1=创作模式 2=剧本类型 3=风格画风） */
const STEP_TITLES = [
  '建立项目', '创作模式', '剧本类型', '风格与画风', '剧本生成', '剧本分解',
  '角色生成', '场景生成', '道具生成', '关系网确认', '故事背景确认', '片段分解', '视频生成',
]

const STEP_COMPONENTS = [
  StepProject, StepMode, StepGenre, StepStyle, StepScript, StepParse,
  StepCharacters, StepScenes, StepProps, StepRelations, StepEra, StepEpisodes, StepVideo,
]

export default function Wizard() {
  const { currentStep, maxReachedStep, projectId, projectName, episodeIdMap, gotoStep, backToEpisodes } = usePilotStore()
  const setPanelOpen = useTaskStore((s) => s.setPanelOpen)
  const ActiveStep = STEP_COMPONENTS[currentStep] ?? StepProject

  return (
    <Layout style={{ minHeight: '100vh' }}>
      <Layout.Header style={{ background: '#fff', padding: '0 24px', display: 'flex', alignItems: 'center', gap: 16 }}>
        <Typography.Title level={4} style={{ margin: 0 }}>shotlib pilot</Typography.Title>
        {projectId && <Typography.Text type="secondary">项目：{projectName}（{projectId.slice(0, 8)}…）</Typography.Text>}
        <Button style={{ marginLeft: 'auto' }} icon={<UnorderedListOutlined />} onClick={() => setPanelOpen(true)}>任务中心</Button>
        {Object.keys(episodeIdMap).length > 0 && (
          <Button icon={<AppstoreOutlined />} onClick={() => backToEpisodes()}>返回分集</Button>
        )}
        <Button onClick={() => usePilotStore.getState().resetSession()}>返回项目列表</Button>
      </Layout.Header>
      <Layout.Content style={{ padding: '24px 24px 96px' }}>
        <Card>
          <Steps
            current={currentStep}
            size="small"
            onChange={(s) => s <= maxReachedStep && gotoStep(s)}
            items={STEP_TITLES.map((t, i) => ({ title: t, disabled: i > maxReachedStep }))}
            style={{ marginBottom: 24, overflowX: 'auto' }}
          />
          {/* 步骤切换由当前步骤组件内的「上一步/下一步」驱动；步骤条仅允许回跳已完成步骤 */}
          <ActiveStep />
        </Card>
      </Layout.Content>
      <FloatButton onClick={() => setPanelOpen(true)} tooltip="任务中心" />
      <TaskPanel />
    </Layout>
  )
}
