import React, { useState } from 'react';
import { Modal, Button, message } from 'antd';
import { Copy, Check, Bot } from 'lucide-react';
import { getAuthToken } from '@/shared/config/api';

interface SkillUsageDialogProps {
  open: boolean;
  onCancel: () => void;
}

/**
 * 智能创作弹窗：登录后提供通用 SKILL.md 地址（纯 markdown，任意 AI 工具可读）。
 *
 * 不依赖 Claude Code 插件系统：skill 与 8 个 agent 契约均为同域静态文本，
 * 零执行权限、零供应链风险。命令里的域名用 window.location.origin 动态拼，部署到任何域名都可用。
 * 授权口径与大厂 Device Flow 一致（见 updates/2026-11-26-agent链接授权登录-不接触密码.md）：
 * 文档不含凭证；agent 读取后自行发起链接授权，把登录链接给用户点「同意」；
 * token 过期（默认 7 天）或收到 401 时，agent 重新发一条链接让用户再次登录。
 */
export const SkillUsageDialog: React.FC<SkillUsageDialogProps> = ({
  open,
  onCancel,
}) => {
  const [copied, setCopied] = useState(false);

  // 用当前站点域名拼 skill 地址：部署到任何域名都能用
  const skillUrl = (() => {
    const origin = window.location.origin;
    return `${origin}/docs/skills/pilot-auto-run/SKILL.md`;
  })();

  // 仅在登录态下允许复制；复制内容是纯 URL，不含 token/密码
  const handleCopy = async () => {
    if (!getAuthToken()) {
      message.warning('请先登录后再复制 skill 地址');
      return;
    }
    try {
      await navigator.clipboard.writeText(skillUrl);
      setCopied(true);
      message.success('已复制 skill 地址');
      setTimeout(() => setCopied(false), 2000);
    } catch {
      message.error('复制失败，请手动复制');
    }
  };

  return (
    <Modal title="智能创作" open={open} onCancel={onCancel} footer={null}>
      <div className="py-4 space-y-5">
        {/* skill 地址 + 复制按钮（登录态门槛，域名动态） */}
        <div>
          <label className="block text-sm font-medium text-text-secondary mb-2">
            Skill 地址（需登录后复制）
          </label>
          <div className="flex items-center gap-2">
            <code className="flex-1 min-w-0 px-3 py-2 rounded-lg bg-bg-tertiary border border-border text-xs text-text-secondary truncate select-all">
              {skillUrl}
            </code>
            <Button
              type="primary"
              icon={copied ? <Check size={15} /> : <Copy size={15} />}
              onClick={handleCopy}
              className="bg-gradient-to-r from-accent-primary to-accent-secondary border-0 flex-shrink-0"
            >
              {copied ? '已复制' : '复制地址'}
            </Button>
          </div>
        </div>

        {/* 用法说明：纯文本 skill + 链接授权 + 过期重新登录 */}
        <div className="rounded-xl border border-border bg-bg-secondary p-4 space-y-3">
          <div className="flex items-center gap-2 text-sm font-medium text-text-primary">
            <Bot size={16} className="text-accent-primary" />
            这是什么？
          </div>
          <p className="text-sm text-text-secondary leading-relaxed">
            这是一份给 <span className="text-text-primary font-medium">AI 工具</span>（如 Claude Code、
            WorkBuddy 等支持多 agent 的工具）使用的「自动做剧」技能手册（纯 markdown 文本）。
            AI 读取后按 pilot 流程自动完成短剧创作，进度实时同步到本站
            <span className="text-text-primary font-medium"> /pilot/:projectId </span>
            页面，任务面板可见全部任务。手册按需引用子文档与 8 个 agent 契约，均为本站静态文本。
          </p>
          <div className="text-sm text-text-secondary leading-relaxed">
            <div className="font-medium text-text-primary mb-1.5">使用方法：</div>
            <ol className="list-decimal list-inside space-y-1.5">
              <li>登录本站后，点击上方按钮复制 skill 地址</li>
              <li>
                把地址发给你的 AI 工具，让它读取（工具会按手册指引按需读取子文档和 agent 契约）。
                AI 随后给你一条
                <span className="text-text-primary font-medium"> 登录链接和核对码</span>
                ，你在网页上登录并点「同意」——
                <span className="text-text-primary font-medium">全程不用提供密码</span>
              </li>
              <li>
                用一句话下达任务：
                <div className="mt-1.5 ml-4 px-3 py-2 rounded-lg bg-bg-tertiary border border-border text-xs space-y-1">
                  <div>
                    <span className="text-accent-primary font-medium">新建：</span>
                    「按这个 skill 给我做一个霸总题材的短剧」（给话题即全自动跑完）
                  </div>
                  <div>
                    <span className="text-accent-primary font-medium">续作：</span>
                    「按这个 skill 打开我的项目继续创作」（可全部托管零询问）
                  </div>
                </div>
              </li>
              <li>
                登录有效期默认 7 天；<span className="text-text-primary font-medium">超期后 AI 会再给你一条登录链接</span>
                ，你重新登录点「同意」即可继续，不用重头开始
              </li>
            </ol>
          </div>
          <p className="text-xs text-text-muted leading-relaxed">
            提示：账号由「点同意时网页上登录的账号」决定，请核对码一致再点；skill 地址请勿转发他人。
            开跑前请确保已在本站「设定」中配好接口 Key / OSS / ComfyUI 等自备配置（SaaS 模式下 AI
            只使用你自己填的配置）。Claude Code 用户如需原生 subagent，也可自行从仓库
            <code className="px-1">.claude/agents/</code> 安装同名定义（非必须）。
          </p>
        </div>
      </div>
    </Modal>
  );
};
