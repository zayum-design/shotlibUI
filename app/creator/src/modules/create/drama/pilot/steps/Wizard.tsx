import { Layout, Steps, Card, Typography, theme as antdTheme } from 'antd'
import {
  FileAddOutlined, AppstoreAddOutlined, TagsOutlined,
  FormatPainterOutlined, FileTextOutlined, ApartmentOutlined, UserAddOutlined, EnvironmentOutlined,
  GiftOutlined, ShareAltOutlined, GlobalOutlined, ScissorOutlined, VideoCameraOutlined, HomeOutlined,
  PlaySquareOutlined,
} from '@ant-design/icons'
import { usePilotStore } from '@/modules/create/drama/pilot/persistence/projectStore'
import { useIsMobile, useIsTablet } from '@/modules/create/drama/pilot/hooks/useIsMobile'
import PilotHeader from '@/modules/create/drama/pilot/home/PilotHeader'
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
import StepMergePreview from './StepMergePreview'

/** 步骤定义：0-13 与用户流程一一对应（1=创作模式 2=剧本类型 3=风格画风 13=合并预览） */
const STEP_TITLES = [
  '建立项目', '创作模式', '剧本类型', '风格与画风', '剧本生成', '剧本分解',
  '角色生成', '场景生成', '道具生成', '关系网确认', '故事背景确认', '片段分解', '视频生成',
  '合并预览',
]

/** 合并预览步索引（纯只读复核步：任何时候都可进入，步骤条不禁用） */
const MERGE_PREVIEW_STEP = 13

/** 各步骤图标（手机端左置竖排步骤条纯图标展示；桌面端横向条文字+图标） */
const STEP_ICONS = [
  <FileAddOutlined key="0" />, <AppstoreAddOutlined key="1" />, <TagsOutlined key="2" />,
  <FormatPainterOutlined key="3" />, <FileTextOutlined key="4" />, <ApartmentOutlined key="5" />,
  <UserAddOutlined key="6" />, <EnvironmentOutlined key="7" />, <GiftOutlined key="8" />,
  <ShareAltOutlined key="9" />, <GlobalOutlined key="10" />, <ScissorOutlined key="11" />,
  <VideoCameraOutlined key="12" />, <PlaySquareOutlined key="13" />,
]

const STEP_COMPONENTS = [
  StepProject, StepMode, StepGenre, StepStyle, StepScript, StepParse,
  StepCharacters, StepScenes, StepProps, StepRelations, StepEra, StepEpisodes, StepVideo,
  StepMergePreview,
]

/** 步骤圆徽标：纯 span 固定宽高 + 50% 圆角（antd Avatar 在 Steps 图标容器内会被挤压成椭圆） */
function StepBadge(props: { icon: React.ReactNode; active: boolean; size?: number }) {
  const { token } = antdTheme.useToken()
  const size = props.size ?? 36
  return (
    <span
      style={{
        width: size,
        height: size,
        borderRadius: '50%',
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        flex: 'none',
        fontSize: Math.round(size * 0.5),
        background: props.active ? token.colorPrimary : token.colorFillTertiary,
        color: props.active ? '#fff' : token.colorTextSecondary,
      }}
    >
      {props.icon}
    </span>
  )
}

export default function Wizard() {
  const { token } = antdTheme.useToken()
  const isMobile = useIsMobile()
  const isTablet = useIsTablet()
  const { currentStep, maxReachedStep, projectId, projectName, episodeIdMap, gotoStep, backToEpisodes } = usePilotStore()
  const ActiveStep = STEP_COMPONENTS[currentStep] ?? StepProject

  /**
   * 步骤条形态（三档）：
   *   手机 <768px          → 左侧窄栏 70px，纯图标（文字另起一行提示）
   *   平板 768~1366px      → 左侧宽栏 180px，图标+文字（**iPad 全部尺寸落这一档**）
   *   桌面 ≥1367px         → 顶部横向条，图标+文字
   * 平板宽度足够放带文字的竖排步骤条，且不占顶部横向空间 ⇒ iPad 下也左置。
   */
  const useSideBar = isMobile || isTablet
  const sideBarWidth = isMobile ? 70 : 180
  const stepIcon = (i: number) => (
    <StepBadge icon={STEP_ICONS[i]} active={i === currentStep} size={isMobile ? 36 : 28} />
  )

  /** 步骤条跳转门控：上一步完成即可打开（N ≤ maxReached+1，前沿步骤可回点；两种形态共用）
   *  例外：合并预览步（13）是**纯只读复核步**，任何时候都可进入（无片段视频时显示空态） */
  const handleStepChange = (s: number) => {
    if (s === MERGE_PREVIEW_STEP || s <= maxReachedStep + 1) gotoStep(s)
  }

  return (
    <Layout style={{ height: '100vh' }}>
      <PilotHeader showBackToEpisodes />

      <Layout>
        {/* 手机端：左侧竖排纯图标步骤条（隐藏文字，点击可回跳已完成步骤）
         * 平板端（含 iPad）：左侧竖排图标+文字步骤条 */}
        {useSideBar && (
          <Layout.Sider
            className={isMobile ? 'pilot-steps-sider' : 'pilot-steps-sider-tablet'}
            width={sideBarWidth}
            style={{
              background: token.colorBgContainer,
              borderRight: `1px solid ${token.colorBorder}`,
              overflow: 'auto',
            }}
          >
            <Steps
              direction="vertical"
              size="small"
              current={currentStep}
              onChange={handleStepChange}
              items={STEP_TITLES.map((t, i) => ({
                icon: stepIcon(i),
                disabled: i !== MERGE_PREVIEW_STEP && i > maxReachedStep + 1,
                // 手机端纯图标展示：title 置空（悬浮/长按经外层 Tooltip 提示步骤名）；
                // 平板端带文字步骤名
                title: isMobile ? '' : t,
              }))}
              style={{ padding: isMobile ? '12px 4px 12px 0' : '12px 8px 12px 8px', position: 'sticky', top: 0 }}
            />
          </Layout.Sider>
        )}

        <Layout.Content
          style={{
            padding: isMobile ? '8px 8px 72px' : isTablet ? '16px 16px 96px' : '24px 24px 96px',
            // 内容区独立滚动：超出高度出滚动条，左侧步骤栏固定顶对齐不动
            overflowY: 'auto',
            height: 'calc(100vh - 56px)',
          }}
        >
          {/* 桌面端：顶部横向步骤条（文字+图标） */}
          {!useSideBar && (
            <Steps
              current={currentStep}
              size="small"
              onChange={handleStepChange}
              items={STEP_TITLES.map((t, i) => ({
                title: t,
                icon: stepIcon(i),
                // 合并预览步（纯只读复核步）始终可点
                disabled: i !== MERGE_PREVIEW_STEP && i > maxReachedStep + 1,
              }))}
              className="pilot-steps-top"
              style={{ marginBottom: 24 }}
            />
          )}
          {/* 手机端当前步骤指示（纯图标步骤条的文字补充） */}
          {isMobile && (
            <Typography.Text type="secondary" style={{ display: 'block', marginBottom: 8, fontSize: 12 }}>
              步骤 {currentStep + 1}/{STEP_TITLES.length} · {STEP_TITLES[currentStep]}
            </Typography.Text>
          )}
          <Card>
            {/* 步骤切换由当前步骤组件内的「上一步/下一步」驱动；步骤条仅允许回跳已完成步骤 */}
            <ActiveStep />
          </Card>
        </Layout.Content>
      </Layout>

    </Layout>
  )
}
