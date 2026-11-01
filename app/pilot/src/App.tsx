import { ConfigProvider } from 'antd'
import zhCN from 'antd/locale/zh_CN'
import { usePilotStore } from '@/persistence/projectStore'
import ProjectList from '@/home/ProjectList'
import Wizard from '@/steps/Wizard'

export default function App() {
  // 会话开关：false=项目列表首页；true=创作向导
  const sessionOpen = usePilotStore((s) => s.sessionOpen)
  return (
    <ConfigProvider locale={zhCN}>
      {sessionOpen ? <Wizard /> : <ProjectList />}
    </ConfigProvider>
  )
}
