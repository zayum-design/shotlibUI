/**
 * 右上角「设定」按钮 + 会员个人配置面板(SaaS 模式)
 *
 * - 仅 SAAS_MODE 开启(saasMode=true)时渲染;关闭时整块不出现
 * - 面板按分组列出全部白名单键:密钥类用 PasswordInput(可点眼睛),
 *   地址类用 Input,枚举类用 Select;每项带「未填写则…」的后果说明
 * - 严格自备语义:未填写 = 对应模型/功能不可用(UPLOAD_MODE 例外,见后端说明)
 * - 导出:把已保存的配置下载为 JSON 文件(纯前端 Blob,后端零参与)
 * - 导入:选择 JSON 文件解析后填充到面板草稿,**点「保存」才真正生效**
 *   (与保存按钮 disabled=无改动 的口径一致);仅接受白名单内键,其余忽略
 * - 保存成功后刷新模型列表(新配置立即生效;进行中的任务不受影响)
 */
import React, { useEffect, useMemo, useState } from 'react';
import { Button, Input, Modal, Select, Upload } from 'antd';
import { Download, Settings2, Upload as UploadIcon } from 'lucide-react';
import { useAuthStore } from '@/shared/stores/authStore';
import { useMemberEnvStore } from '@/shared/stores/memberEnvStore';
import { PasswordInput } from '@/shared/components/ui/PasswordInput';
import { message as globalMessage } from '@/shared/utils/message';

export const MemberEnvSettingsButton: React.FC<{ compact?: boolean }> = ({
  compact,
}) => {
  const { saasMode, keys, values, loaded, load, save } = useMemberEnvStore();
  const username = useAuthStore((s) => s.member?.username) || 'member';
  const [open, setOpen] = useState(false);
  /** 面板内的草稿(打开时从已保存值拷贝;空串=未填写) */
  const [draft, setDraft] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!loaded) void load();
  }, [loaded, load]);

  // 按 keys 的出现顺序分组(后端清单顺序即展示顺序)
  const groups = useMemo(() => {
    const map = new Map<string, typeof keys>();
    for (const k of keys) {
      const list = map.get(k.group) || [];
      list.push(k);
      map.set(k.group, list);
    }
    return Array.from(map.entries());
  }, [keys]);

  // 草稿与已保存值是否有差异(保存按钮的可用条件;hooks 规则:必须在 early return 之前)
  const isDirty = useMemo(() => {
    const allKeys = new Set([...Object.keys(draft), ...Object.keys(values)]);
    for (const k of allKeys) {
      if ((draft[k] ?? '').trim() !== (values[k] ?? '').trim()) return true;
    }
    return false;
  }, [draft, values]);

  if (!loaded || !saasMode) return null;

  const openPanel = () => {
    setDraft({ ...values });
    setOpen(true);
  };

  const handleSave = async () => {
    // 全量提交(draft 原样;空串即「删除该项覆盖」),与后端全量替换口径一致
    const payload: Record<string, string> = {};
    for (const k of keys) payload[k.key] = (draft[k.key] ?? '').trim();
    setSaving(true);
    try {
      await save(payload);
      globalMessage.success('已保存,立即生效(进行中的任务不受影响)');
      // 刷新模型列表:按新配置重算可用性(动态 import,避免 shared→modules 静态反向依赖)
      try {
        const { useWorkflowStore } = await import(
          '@/modules/create/drama/workflow/stores/workflowStore'
        );
        void useWorkflowStore.getState().loadModels();
      } catch {
        /* 非工作流上下文,忽略 */
      }
      setOpen(false);
    } catch (e) {
      globalMessage.error(e instanceof Error ? e.message : '保存失败,请重试');
    } finally {
      setSaving(false);
    }
  };

  /** 导出:把已保存的生效配置下载为 JSON(含版本与导出时间;纯前端,几 KB Blob 无忧) */
  const handleExport = () => {
    const payload = {
      version: 1,
      app: 'shotlib member-env',
      exportedAt: new Date().toISOString(),
      values,
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], {
      type: 'application/json',
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `shotlib-设定-${username}-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    URL.revokeObjectURL(url);
    globalMessage.success('配置已导出为 JSON 文件');
  };

  /**
   * 导入:解析 JSON 文件并填充到面板草稿(不直接保存)。
   * - 兼容两种格式:导出格式 { version, exportedAt, values } 与纯 values 对象
   * - 仅接受白名单内键(其余忽略);导入后 isDirty=true,保存按钮亮起,用户检查后手动保存
   */
  const handleImportFile = async (file: File): Promise<boolean> => {
    try {
      const text = await file.text();
      if (text.length > 256 * 1024) {
        globalMessage.error('导入失败:文件过大(配置 JSON 不可能超过 256KB)');
        return false;
      }
      const parsed: unknown = JSON.parse(text);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('format');
      }
      const obj = parsed as Record<string, unknown>;
      const raw =
        obj.values && typeof obj.values === 'object' && !Array.isArray(obj.values)
          ? (obj.values as Record<string, unknown>)
          : obj;
      const filled: Record<string, string> = {};
      for (const meta of keys) {
        const v = raw[meta.key];
        if (typeof v === 'string' && v.trim()) filled[meta.key] = v.trim();
      }
      if (Object.keys(filled).length === 0) {
        globalMessage.warning('文件中没有可识别的配置项(须为本面板白名单内的键)');
        return false;
      }
      setDraft((d) => ({ ...d, ...filled }));
      globalMessage.success(
        `已导入 ${Object.keys(filled).length} 项到表单,请检查后点「保存」生效`,
      );
    } catch (e) {
      globalMessage.error(
        e instanceof Error && e.message !== 'format'
          ? `导入失败:${e.message}`
          : '导入失败:不是合法的配置 JSON',
      );
    }
    return false; // 阻止 antd Upload 的真实上传(纯前端解析)
  };

  /** 单项输入控件:类型分流(text=密码框 / url=输入框 / enum=下拉) */
  const renderValueInput = (
    meta: (typeof keys)[number],
    value: string,
    onChange: (v: string) => void,
  ) => {
    if (meta.type === 'enum') {
      return (
        <Select
          value={value || undefined}
          onChange={(v) => onChange(typeof v === 'string' ? v : '')}
          options={(meta.options || []).map((opt) => ({ label: opt, value: opt }))}
          allowClear
          placeholder="未填写"
          style={{ width: '100%' }}
        />
      );
    }
    if (meta.type === 'url') {
      return (
        <Input
          value={value}
          onChange={(e) => onChange(e.target.value)}
          placeholder="未填写(http:// 或 https:// 开头)"
          allowClear
        />
      );
    }
    return (
      <PasswordInput
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder="未填写"
        allowClear
      />
    );
  };

  return (
    <>
      <Button
        icon={<Settings2 size={16} />}
        onClick={openPanel}
        title="设定(我的接口密钥与服务配置)"
      >
        {compact ? null : '设定'}
      </Button>

      <Modal
        title="个人设定(接口密钥与服务配置)"
        open={open}
        onCancel={() => setOpen(false)}
        width={680}
        footer={
          <div className="flex items-center justify-end gap-2">
            <Button onClick={() => setOpen(false)}>取消</Button>
            <Button
              type="primary"
              loading={saving}
              disabled={!isDirty}
              onClick={handleSave}
            >
              保存
            </Button>
          </div>
        }
      >
        {/* 顶部工具行:说明 + 导入/导出(导入填充草稿,保存才生效) */}
        <div className="flex items-center justify-between gap-3 mb-4">
          <span className="text-xs text-text-muted">
            各会员配置互不影响;未填写的项按说明不可用
          </span>
          <div className="flex items-center gap-2 flex-shrink-0">
            <Button
              size="small"
              icon={<Download size={14} />}
              onClick={handleExport}
            >
              导出
            </Button>
            <Upload
              accept=".json,application/json"
              showUploadList={false}
              beforeUpload={(file) => {
                void handleImportFile(file);
                return false;
              }}
            >
              <Button size="small" icon={<UploadIcon size={14} />}>
                导入
              </Button>
            </Upload>
          </div>
        </div>
        <div className="max-h-[60vh] overflow-y-auto pr-1 flex flex-col gap-6">
          {groups.map(([group, items]) => (
            <div key={group}>
              <div className="text-sm font-semibold text-text-primary mb-3">
                {group}
              </div>
              <div className="flex flex-col gap-4">
                {items.map((meta) => (
                  <div key={meta.key}>
                    <div className="flex items-baseline gap-2 mb-1">
                      <span className="text-sm text-text-primary">
                        {meta.label}
                      </span>
                      <code className="text-[11px] text-text-muted">
                        {meta.key}
                      </code>
                    </div>
                    {renderValueInput(meta, draft[meta.key] ?? '', (v) =>
                      setDraft((d) => ({ ...d, [meta.key]: v })),
                    )}
                    {meta.description && (
                      <div className="text-[11px] text-text-muted mt-1">
                        {meta.description}
                      </div>
                    )}
                  </div>
                ))}
              </div>
            </div>
          ))}
        </div>
      </Modal>
    </>
  );
};

export default MemberEnvSettingsButton;
