/**
 * 融入画风按钮（2026-11-27 三层可编辑架构）
 *
 * 行为：取当前画风的对应素材画风要求（art-styles/<id>/<asset>.md 正向，经
 * GET art-style-prompts）→ 调后端融合接口（事实描述原样保留，画风要点落在对象上）
 * → 弹窗左右对比原文/融合结果 → 创作者确认写回（onApply）或取消。
 * 后端不做存储；默认不融合——画风已在分解时写入提示词，本按钮用于
 * 手写的新条目或想重新应用画风时。
 */
import { useState } from 'react';
import { Button, Modal, message } from 'antd';
import { Palette } from 'lucide-react';
import { useMemo } from 'react';
import { useWorkflowStore } from '../stores/workflowStore';
import { diffPromptTokens, type DiffToken } from '../utils/promptDiff';
import { fetchArtStylePromptsApi, fuseStyleApi } from '../api/scriptApi';

export type FuseStyleAssetType = 'avatar' | 'views' | 'portrait' | 'scene' | 'prop';

const ASSET_LABEL: Record<FuseStyleAssetType, string> = {
  avatar: '头像',
  views: '多视图',
  portrait: '形象照',
  scene: '场景',
  prop: '道具',
};

interface FuseStyleButtonProps {
  /** 按钮文案前缀（如「头像提示词」→ 按钮「融入画风」） */
  label?: string;
  assetType: FuseStyleAssetType;
  /** 原提示词 */
  prompt: string;
  /** 融合确认后的写回回调 */
  onApply: (fused: string) => void;
  /** 文本模型（可选，默认 deepseek） */
  model?: string;
  disabled?: boolean;
}

export function FuseStyleButton({
  label,
  assetType,
  prompt,
  onApply,
  model,
  disabled,
}: FuseStyleButtonProps) {
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [fused, setFused] = useState('');
  const [error, setError] = useState('');

  const run = async () => {
    const text = prompt || '';
    if (!text.trim()) {
      message.warning(`${ASSET_LABEL[assetType]}提示词为空，无需融合画风`);
      return;
    }
    setLoading(true);
    setError('');
    try {
      const { artStyle } = useWorkflowStore.getState();
      if (!artStyle) {
        message.warning('尚未选择画风（step1），无法融合');
        return;
      }
      const res = await fetchArtStylePromptsApi(artStyle);
      const stylePrompt = res?.data?.assets?.[assetType]?.positive || '';
      if (!stylePrompt) {
        message.warning(`该画风缺少${ASSET_LABEL[assetType]}画风要求，无法融合`);
        return;
      }
      // 融合前检测：原提示词已包含该画风要求（分解时大模型已写入/兜底已追加）⇒ 再融合就是
      // 把同一段重复追加，毫无意义。按短语覆盖率判定（≥60% 视为已包含），直接提示不执行。
      const phrases = stylePrompt.split(/[，,]/).map((p) => p.trim()).filter(Boolean);
      const hit = phrases.filter((p) => text.includes(p)).length;
      const coverage = phrases.length ? hit / phrases.length : 0;
      if (coverage >= 0.6) {
        message.info(
          `当前${ASSET_LABEL[assetType]}提示词已包含「${label || ''}」画风要求（覆盖 ${Math.round(coverage * 100)}%），无需融合。本按钮用于手写的新条目或被删掉画风后恢复。`,
          5,
        );
        return;
      }
      const fuseRes = await fuseStyleApi(text, stylePrompt, artStyle, model);
      const fusedText = fuseRes?.data?.fused || '';
      if (!fusedText) throw new Error('融合结果为空');
      setFused(fusedText);
      setOpen(true);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      message.error(`融合画风失败：${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setLoading(false);
    }
  };

  // 原提示词 vs 融合后 的 token 级差异（与 AI 改写弹窗同一 diff 实现：绿=新增画风词，红=被删内容）
  const diff = useMemo(
    () => (open ? diffPromptTokens(prompt || '', fused) : null),
    [open, prompt, fused],
  );
  const renderColumn = (tokens: DiffToken[], changedType: 'del' | 'add') => (
    <div className="bg-bg-tertiary rounded p-2 text-xs leading-relaxed whitespace-pre-wrap break-all max-h-80 overflow-y-auto min-h-[4rem]">
      {tokens.length === 0 ? (
        <span className="text-text-muted">（空）</span>
      ) : (
        tokens.map((tk, i) =>
          tk.type === changedType ? (
            <span
              key={i}
              className={
                changedType === 'del'
                  ? 'bg-red-500/15 text-red-500 rounded-sm'
                  : 'bg-green-500/15 text-green-600 rounded-sm'
              }
            >
              {tk.t}
            </span>
          ) : (
            <span key={i}>{tk.t}</span>
          ),
        )
      )}
    </div>
  );

  return (
    <>
      <Button
        size="small"
        icon={<Palette size={12} />}
        loading={loading}
        disabled={disabled}
        onClick={run}
        title={`把当前画风的${ASSET_LABEL[assetType]}画风要求融入${label || '提示词'}——仅用于手写的新条目或画风被删后恢复；分解产出的提示词已自带画风，无需融合`}
      >
        融入画风
      </Button>
      <Modal
        open={open}
        title={`融入画风 · ${ASSET_LABEL[assetType]}`}
        width={860}
        okText="确认写回"
        cancelText="取消"
        onCancel={() => setOpen(false)}
        onOk={() => {
          onApply(fused);
          setOpen(false);
          message.success('已写回融合结果（原提示词可撤销：再点一次 Ctrl+Z 或手动改回）');
        }}
      >
        {error && <div className="text-red-500 mb-2 text-sm">{error}</div>}
        {/* 双栏对比：原提示词 | 融合后（差异高亮：绿色=新增的画风词，红色=被删内容） */}
        <div className="grid grid-cols-2 gap-3">
          <div>
            <div className="text-xs text-red-500 mb-1">原提示词</div>
            {renderColumn(diff?.oldCol || [], 'del')}
          </div>
          <div>
            <div className="text-xs text-green-600 mb-1">融合后（差异高亮：事实原样保留 + 新增画风词）</div>
            {renderColumn(diff?.newCol || [], 'add')}
          </div>
        </div>
        <p className="text-xs text-text-muted bg-bg-tertiary rounded p-2 mt-3">
          绿色为本次新增的{ASSET_LABEL[assetType]}画风要求；事实描述应保持不变（如有红色删除项请取消并反馈）。
        </p>
      </Modal>
    </>
  );
}
