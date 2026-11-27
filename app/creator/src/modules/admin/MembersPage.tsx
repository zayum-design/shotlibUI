/**
 * 成员管理页（/admin/members）
 *
 * 仅超级管理员可用（后端 /api/admin/members 有 @Roles('super_admin') 校验）。
 * 功能：添加会员（用户名 + 初始密码）+ 会员列表 + 禁用/启用 + 删除（连项目数据一并清除）。
 * 新会员登录后只能看到 member_id = 自己 uid 的项目。
 */
import React, { useCallback, useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Button, Input, Table, Tag, App as AntApp } from 'antd';
import {
  ArrowLeft,
  Ban,
  Loader2,
  Play,
  Trash2,
  UserPlus,
  Users,
} from 'lucide-react';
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
  const { message, modal } = AntApp.useApp();

  const [members, setMembers] = useState<MemberRow[]>([]);
  const [loading, setLoading] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  /** 行级操作进行中标记（禁用/启用/删除按钮转圈并整体禁用,防重复提交） */
  const [busyId, setBusyId] = useState<number | null>(null);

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

  /** 禁用/启用（带确认;禁用后该账号所有登录态立即失效） */
  const handleToggleStatus = (row: MemberRow) => {
    const disabling = row.status === 'active';
    if (disabling) {
      modal.confirm({
        title: `禁用会员「${row.username}」？`,
        content: '禁用后该账号将立即无法登录（含手机端已登录会话），可随时重新启用。',
        okText: '确认禁用',
        cancelText: '取消',
        onOk: () => doSetStatus(row, 'disabled'),
      });
    } else {
      void doSetStatus(row, 'active');
    }
  };

  const doSetStatus = async (row: MemberRow, status: 'active' | 'disabled') => {
    setBusyId(row.id);
    try {
      const res = await authApi.setMemberStatus(row.id, status);
      if (res?.success) {
        message.success(status === 'disabled' ? `已禁用 ${row.username}` : `已启用 ${row.username}`);
        await loadMembers();
      } else {
        message.error(res?.message || '操作失败');
      }
    } catch (e) {
      message.error(e instanceof Error ? e.message : '操作失败');
    } finally {
      setBusyId(null);
    }
  };

  /** 删除会员（二次确认;连名下全部项目与关联数据一并清除,不可恢复） */
  const handleDelete = (row: MemberRow) => {
    modal.confirm({
      title: `删除会员「${row.username}」？`,
      content: (
        <div className="text-sm">
          <p style={{ color: '#cf1322', fontWeight: 600 }}>
            将永久删除该账号名下的全部数据，不可恢复：
          </p>
          <ul className="mt-2 pl-4 list-disc" style={{ color: '#8c8c8c' }}>
            <li>全部项目（短剧 / 即时创作，含回收站）及项目内角色、场景、片段、视频、任务记录</li>
            <li>账号的个人接口配置（Key / OSS / ComfyUI 地址）与偏好设置</li>
            <li>账号本身（删除后同名账号可重新创建，uid 重新分配）</li>
          </ul>
        </div>
      ),
      okText: '确认删除',
      okButtonProps: { danger: true },
      cancelText: '取消',
      onOk: async () => {
        setBusyId(row.id);
        try {
          const res = await authApi.deleteMember(row.id);
          if (res?.success) {
            message.success(`已删除 ${row.username} 及其名下全部数据`);
            await loadMembers();
          } else {
            message.error(res?.message || '删除失败');
          }
        } catch (e) {
          message.error(e instanceof Error ? e.message : '删除失败');
        } finally {
          setBusyId(null);
        }
      },
    });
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
    {
      title: '操作',
      key: 'actions',
      width: 200,
      // 超管账号（自己）不提供操作入口——后端同样拒绝（防自锁/防删超管）
      render: (_value: unknown, row: MemberRow) =>
        row.isSuperAdmin ? (
          <span className="text-text-muted text-xs">—</span>
        ) : (
          <div className="flex items-center gap-2">
            <Button
              size="small"
              icon={busyId === row.id ? <Loader2 size={13} className="animate-spin" /> : row.status === 'active' ? <Ban size={13} /> : <Play size={13} />}
              onClick={() => handleToggleStatus(row)}
              disabled={busyId !== null}
            >
              {row.status === 'active' ? '禁用' : '启用'}
            </Button>
            <Button
              size="small"
              danger
              icon={<Trash2 size={13} />}
              onClick={() => handleDelete(row)}
              disabled={busyId !== null}
            >
              删除
            </Button>
          </div>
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
