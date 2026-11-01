import { ConfigProvider } from 'antd'
import zhCN from 'antd/locale/zh_CN'
import Wizard from '@/steps/Wizard'

export default function App() {
  return (
    <ConfigProvider locale={zhCN}>
      <Wizard />
    </ConfigProvider>
  )
}
