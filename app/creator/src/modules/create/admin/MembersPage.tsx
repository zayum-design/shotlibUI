/**
 * 成员管理页（/admin/members）
 *
 * 仅超级管理员可用（后端 /api/admin/members 有 @Roles('super_admin') 校验）。
 * 功能：添加会员（用户名 + 初始密码）+ 会员列表。
 * 新会员登录后只能看到 member_id = 自己 uid 的项目。
 */
import React, { useCallback, useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Button, Input, Table, Tag, App as AntApp } from 'antd';
import { ArrowLeft, Loader2, UserPlus, Users } from 'lucide-react';
import { authApi, type MemberProfile } from '@/shared/api/authApi';
import { PasswordInput } from '@/shared/components/ui/PasswordInput';

interface MemberRow {
  id: number;
  username: string;
  isSuperAdmin: boolean;
  status: string;
  createdAt: string | null;
}

export const MembersPage: React.FC = () => {
  const navigate = useNavigate();
  const { message } = AntApp.useApp();

  const [members, setMembers] = useState<MemberRow[]>([]);
  const [loading, setLoading] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');

  const loadMembers = useCallback(async () => {
    setLoading(true);
    try {
      const res = await authApi.listMembers();
      if (res?.success && Array.isArray(res.data)) {
        setMembers(res.data as MemberRow[]);
      } else {
        setMembers([]);
        message.error(res?.message || '会员列表加载失败');
      }
    } catch (e) {
      setMembers([]);
      message.error(e instanceof Error ? e.message : '会员列表加载失败');
    } finally {
      setLoading(false);
    }
  }, [message]);

  useEffect(() => {
    void loadMembers();
  }, [loadMembers]);

  const handleAdd = async () => {
    if (!username.trim()) {
      message.warning('请输入用户名');
      return;
    }
    if (!password) {
      message.warning('请输入密码');
      return;
    }
    if (password.length < 6) {
      message.warning('密码至少 6 位');
      return;
    }
    setSubmitting(true);
    try {
      const res = await authApi.createMember(username.trim(), password);
      if (res?.success && res.data) {
        message.success(`会员 ${res.data.username} 创建成功（uid:${res.data.id}）`);
        setUsername('');
        setPassword('');
        await loadMembers();
      } else {
        message.error(res?.message || '添加会员失败');
      }
    } catch (e) {
      message.error(e instanceof Error ? e.message : '添加会员失败');
    } finally {
      setSubmitting(false);
    }
  };

  const formatDate = (value: string | null) => {
    if (!value) return '-';
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return '-';
    return date.toLocaleString('zh-CN', {
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    });
  };

  const columns = [
    {
      title: 'UID',
      dataIndex: 'id',
      width: 80,
      render: (value: number) => <span className="text-text-secondary">{value}</span>,
    },
    {
      title: '用户名',
      dataIndex: 'username',
      render: (value: string) => (
        <span className="font-medium text-text-primary">{value}</span>
      ),
    },
    {
      title: '角色',
      dataIndex: 'isSuperAdmin',
      width: 140,
      render: (value: boolean) =>
        value ? (
          <Tag color="gold">超级管理员</Tag>
        ) : (
          <Tag color="default">会员</Tag>
        ),
    },
    {
      title: '状态',
      dataIndex: 'status',
      width: 100,
      render: (value: string) =>
        value === 'active' ? (
          <Tag color="green">正常</Tag>
        ) : (
          <Tag color="red">禁用</Tag>
        ),
    },
    {
      title: '创建时间',
      dataIndex: 'createdAt',
      width: 180,
      render: (value: string | null) => (
        <span className="text-text-muted text-xs">{formatDate(value)}</span>
      ),
    },
  ];

  return (
    <div className="min-h-screen bg-bg-primary">
      <main className="w-full px-6 py-12">
        <div className="max-w-4xl mx-auto">
          {/* 标题区 */}
          <div className="flex items-center justify-between mb-8">
            <div className="flex items-center gap-3">
              <Button
                icon={<ArrowLeft size={16} />}
                onClick={() => navigate('/')}
              >
                返回项目列表
              </Button>
              <div>
                <h2 className="text-2xl font-bold text-text-primary flex items-center gap-2">
                  <Users size={22} className="text-accent-primary" />
                  成员管理
                </h2>
                <p className="text-text-secondary mt-1">
                  添加会员账号；会员登录后只能看到属于自己的项目
                </p>
              </div>
            </div>
          </div>

          {/* 添加会员 */}
          <div className="rounded-xl border border-border bg-bg-secondary p-5 mb-6">
            <h3 className="text-sm font-semibold text-text-primary mb-4 flex items-center gap-2">
              <UserPlus size={16} className="text-accent-primary" />
              添加会员
            </h3>
            <div className="flex flex-wrap items-center gap-3">
              <Input
                value={username}
                onChange={(e) => setUsername(e.target.value)}
                placeholder="用户名（2~64 位，不含空格）"
                className="max-w-[240px]"
                disabled={submitting}
                onPressEnter={handleAdd}
              />
              <PasswordInput
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder="初始密码（至少 6 位）"
                className="max-w-[240px]"
                disabled={submitting}
                onPressEnter={handleAdd}
              />
              <Button
                type="primary"
                icon={
                  submitting ? (
                    <Loader2 size={16} className="animate-spin" />
                  ) : (
                    <UserPlus size={16} />
                  )
                }
                onClick={handleAdd}
                disabled={submitting}
                className="bg-gradient-to-r from-accent-primary to-accent-secondary border-0"
              >
                {submitting ? '添加中...' : '确定添加'}
              </Button>
            </div>
          </div>

          {/* 会员列表 */}
          <div className="rounded-xl border border-border bg-bg-secondary p-5">
            <Table<MemberRow>
              rowKey="id"
              columns={columns}
              dataSource={members}
              loading={loading}
              pagination={false}
              size="middle"
              locale={{ emptyText: '暂无会员' }}
            />
          </div>
        </div>
      </main>
    </div>
  );
};

export default MembersPage;
