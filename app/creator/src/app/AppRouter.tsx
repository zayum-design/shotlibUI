/**
 * 开源版路由（由 oss-sync 整文件替换）
 * 仅保留「剧本生成短剧」相关路由：项目入口 / 工作流 / 即时创作
 */
import { BrowserRouter, Routes, Route } from 'react-router-dom';
import { InstantCreatePage } from '@/modules/create/drama/instant/pages/InstantCreatePage';
import { MobileDramaPage } from '@/modules/create/drama/mobile/pages/MobileDramaPage';
import PilotPage from '@/modules/create/drama/pilot/PilotPage';
import { AgentAuthorizePage } from '@/shared/components/AgentAuthorizePage';
import App from './App';
import { GlobalFloatingButtons } from '@/shared/components/ui/GlobalFloatingButtons';
import { GlobalLoading } from '@/shared/components/ui/GlobalLoading';

const AppRouter = () => {
  return (
    <BrowserRouter>
      <Routes>
        {/* 首页 - 短剧项目入口（含新建项目/项目列表） */}
        <Route path="/" element={<App key="home" />} />
        <Route path="/create/drama" element={<App key="drama" />} />

        {/* 工作流页面（无 projectId 时回退到入口页） */}
        <Route path="/workflow" element={<App key="workflow" />} />
        <Route path="/create/drama/workflow/:projectId" element={<App key="drama-workflow" />} />
        <Route path="/create/creative/workflow/:projectId" element={<App key="creative-workflow" />} />

        {/* 创意短视频项目入口 */}
        <Route path="/create/creative" element={<App key="creative" />} />

        {/* 会员登录页（未登录时全站都渲染登录页，此路由用于带 redirect 回跳） */}
        <Route path="/login" element={<App key="login" />} />

        {/* 成员管理页（仅超级管理员：添加会员 + 会员列表） */}
        <Route path="/admin/members" element={<App key="admin-members" />} />

        {/* 短剧即时创作页面 */}
        <Route path="/create/drama/instant" element={<InstantCreatePage key="drama-instant" />} />
        <Route path="/create/drama/instant/:projectId" element={<InstantCreatePage key="drama-instant-with-id" />} />

        {/* 手机扫码只读页（开源版无免登桥接，票据兑换失败时回退登录页回跳） */}
        <Route path="/m/drama/:projectId" element={<MobileDramaPage key="mobile-drama" />} />

        {/* pilot 全流程创作向导（creator 内模块，与 mobile 并列；二维码直达 /pilot/:projectId?t=） */}
        <Route path="/pilot/:projectId?" element={<PilotPage key="pilot" />} />

        {/* agent 链接授权确认页：AI 助手不接触密码——它发起请求并给出链接，用户在此登录并同意后，
            助手取得与网页登录同口径的登录信息（/agent-auth?auth=<authId>） */}
        <Route path="/agent-auth" element={<AgentAuthorizePage key="agent-auth" />} />

        {/* 404 页面 */}
        <Route path="*" element={<div key="404">页面不存在</div>} />
      </Routes>
      {/* 全局挂载，保证 instant 等不经 App 的路由也能展示全屏 loading */}
      <GlobalLoading />
      <GlobalFloatingButtons />
    </BrowserRouter>
  );
};

export default AppRouter;
