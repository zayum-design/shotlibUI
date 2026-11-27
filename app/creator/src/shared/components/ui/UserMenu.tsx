/**
 * 右上角「我的」菜单 + 「添加会员」入口（开源版会员体系）
 *
 * - 「我的」下拉：当前用户名（含超级管理员标记）+ 修改密码 + 注销登录
 * - 「添加会员」：仅超级管理员可见，跳转 /admin/members 成员管理页
 *
 * compact 模式用于工作流页头（控件密集，只留图标）。
 */
import React, { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Button, Dropdown, Modal } from 'antd';
import { KeyRound, LogOut, User, UserPlus } from 'lucide-react';
import { useAuthStore } from '@/shared/stores/authStore';
import { message } from '@/shared/utils/message';
import { PasswordInput } from '@/shared/components/ui/PasswordInput';
import { MemberEnvSettingsButton } from '@/shared/components/ui/MemberEnvSettingsButton';

export const UserMenu: React.FC<{ compact?: boolean }> = ({ compact }) => {
  const navigate = useNavigate();
  const { member, isAuthenticated, logout, changePassword } = useAuthStore();
  const [loggingOut, setLoggingOut] = useState(false);
  const [pwdOpen, setPwdOpen] = useState(false);
  const [oldPassword, setOldPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [pwdSubmitting, setPwdSubmitting] = useState(false);

  if (!isAuthenticated || !member) return null;

  const handleLogout = () => {
    Modal.confirm({
      title: '注销登录',
      content: '确认退出当前账号？退出后需要重新登录才能查看项目。',
      okText: '退出登录',
      cancelText: '取消',
      onOk: async () => {
        setLoggingOut(true);
        try {
          await logout();
        } catch {
          setLoggingOut(false);
          message.error('退出登录失败，请重试');
        }
      },
    });
  };

  const resetPwdForm = () => {
    setOldPassword('');
    setNewPassword('');
    setConfirmPassword('');
  };

  const handleChangePassword = async () => {
    if (!oldPassword) {
      message.warning('请输入原密码');
      return;
    }
    if (!newPassword || newPassword.length < 6) {
      message.warning('新密码至少 6 位');
      return;
    }
    if (newPassword !== confirmPassword) {
      message.warning('两次输入的新密码不一致');
      return;
    }
    setPwdSubmitting(true);
    try {
      await changePassword(oldPassword, newPassword);
      message.success('密码修改成功，请牢记新密码');
      setPwdOpen(false);
      resetPwdForm();
    } catch (e) {
      message.error(e instanceof Error ? e.message : '密码修改失败');
    } finally {
      setPwdSubmitting(false);
    }
  };

  const menuItems = [
    {
      key: 'profile',
      disabled: true,
      label: (
        <div className="py-1">
          <div className="text-sm font-medium text-text-primary">
            {member.username}
          </div>
          <div className="text-[11px] text-text-muted">
            uid:{member.id}
            {member.isSuperAdmin ? ' · 超级管理员' : ''}
          </div>
        </div>
      ),
    },
    { type: 'divider' as const },
    {
      key: 'change-password',
      icon: <KeyRound size={14} />,
      label: '修改密码',
      onClick: () => setPwdOpen(true),
    },
    {
      key: 'logout',
      icon: <LogOut size={14} />,
      label: '注销登录',
      danger: true,
      onClick: handleLogout,
    },
  ];

  return (
    <>
      <div className="flex items-center gap-2">
        {/* 会员个人设定(SaaS 模式,2026-11-26):内部自带 saasMode 探测与面板,
            未开启时整块不渲染,这里无条件挂载即可 */}
        <MemberEnvSettingsButton compact={compact} />
        {member.isSuperAdmin && (
          <Button
            icon={<UserPlus size={16} />}
            onClick={() => navigate('/admin/members')}
            title="添加会员"
          >
            {compact ? null : '添加会员'}
          </Button>
        )}
        <Dropdown
          menu={{ items: menuItems }}
          trigger={['click']}
          placement="bottomRight"
        >
          <Button icon={<User size={16} />} loading={loggingOut} title="我的">
            {compact ? null : '我的'}
          </Button>
        </Dropdown>
      </div>

      {/* 修改密码 */}
      <Modal
        title="修改密码"
        open={pwdOpen}
        onCancel={() => {
          setPwdOpen(false);
          resetPwdForm();
        }}
        onOk={handleChangePassword}
        okText="确定修改"
        cancelText="取消"
        confirmLoading={pwdSubmitting}
        destroyOnHidden
      >
        <div className="pt-2">
          <label className="block text-xs text-text-secondary mb-1.5">
            原密码
          </label>
          <PasswordInput
            value={oldPassword}
            onChange={(e) => setOldPassword(e.target.value)}
            placeholder="请输入原密码"
            autoComplete="current-password"
            disabled={pwdSubmitting}
            className="mb-4"
          />

          <label className="block text-xs text-text-secondary mb-1.5">
            新密码
          </label>
          <PasswordInput
            value={newPassword}
            onChange={(e) => setNewPassword(e.target.value)}
            placeholder="至少 6 位"
            autoComplete="new-password"
            disabled={pwdSubmitting}
            className="mb-4"
          />

          <label className="block text-xs text-text-secondary mb-1.5">
            确认新密码
          </label>
          <PasswordInput
            value={confirmPassword}
            onChange={(e) => setConfirmPassword(e.target.value)}
            placeholder="再次输入新密码"
            autoComplete="new-password"
            disabled={pwdSubmitting}
            onPressEnter={handleChangePassword}
          />
        </div>
      </Modal>
    </>
  );
};

export default UserMenu;
