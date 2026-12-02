import { useState } from 'react';
import { Button, Input, Modal, Radio, Select } from 'antd';
import { ClipboardCheck } from 'lucide-react';
import { useWorkflowStore } from '../stores/workflowStore';
import { diffScriptLines, collapseUnchangedLines } from '../utils/scriptDiffUtils';
import type { CharacterRevisionSuggestions } from '../api/scriptApi';
import { message } from '@/shared/utils/message';

const { TextArea } = Input;

/** 观众审阅：预设目标受众群体（可自由输入自定义群体） */
const AUDIENCE_PRESETS = [
  '都市职场女性',
  '下沉市场中老年（银发族）',
  'Z 世代学生党',
  '男频热血青年',
  '甜宠少女心',
  '宝妈群体',
  '小镇青年',
  '泛大众短剧受众',
];

interface ScriptReviewButtonProps {
  disabled?: boolean;
}

/**
 * 「校验修改剧本」按钮（含完整弹窗流程）：
 * 校验审阅 → 报告展示 → 可按建议直接修改；修改剧本 → 差异对比 → 确认后应用；
 * 观众审阅 → 选择目标受众 → 构建观众 agent 以观众视角审阅 → 报告展示。
 * 从 ScriptReview 步骤提取为共享组件，供第1集步骤2正文与第2集+「生成的剧本」工具行复用
 * （两者布局与功能保持一致，已分解后锁定禁用）。
 */
export const ScriptReviewButton: React.FC<ScriptReviewButtonProps> = ({ disabled }) => {
  const {
    script,
    reviewScript,
    isReviewingScript,
    applyModifiedScript,
    completeMissingCharacters,
    applyCharacterRenames,
    creationMode,
  } = useWorkflowStore();

  // 校验/修改剧本 dialog 状态
  const [reviewModalOpen, setReviewModalOpen] = useState(false);
  const [reviewMode, setReviewMode] = useState<'review' | 'modify' | 'audience-review'>('review');
  const [reviewRequirement, setReviewRequirement] = useState('');
  // 观众审阅：目标受众群体（2026-11-29 三模式隔离：打开弹窗时按创作模式预填默认三档，
  // 与后端观众 agent 的构建口径一致——付费短剧看追看意愿 / 电影叙事看沉浸感 / 氛围影像看情绪包围）
  const [audiences, setAudiences] = useState<string[]>([]);
  const normalizedCreationMode =
    creationMode === 'story' || creationMode === 'mood' ? creationMode : 'drama';
  const DEFAULT_AUDIENCES: Record<'drama' | 'story' | 'mood', string[]> = {
    drama: ['泛大众短剧受众', '下沉市场中老年（银发族）', 'Z 世代学生党'],
    story: ['都市职场女性', '小镇青年', 'Z 世代学生党'],
    mood: ['都市职场女性', 'Z 世代学生党', '宝妈群体'],
  };
  // 校验审阅报告展示
  const [reviewReport, setReviewReport] = useState<string | null>(null);
  // 当前展示的报告是否为观众审阅（弹窗标题区分）
  const [reportIsAudience, setReportIsAudience] = useState(false);
  // 校验审阅报告附带的角色清单修订建议（缺失角色/改名）
  const [characterSuggestions, setCharacterSuggestions] = useState<CharacterRevisionSuggestions | null>(null);
  const [isApplyingCharacterSuggestions, setIsApplyingCharacterSuggestions] = useState(false);
  // 修改差异对比：修改成功后暂存新旧剧本，确认后才应用
  const [pendingDiff, setPendingDiff] = useState<{ oldScript: string; newScript: string; newSummary?: string } | null>(null);
  const [isApplyingDiff, setIsApplyingDiff] = useState(false);

  const handleOpenReviewModal = () => {
    if (!script.trim()) {
      message.warning('剧本内容为空，无法校验或修改');
      return;
    }
    setReviewMode('review');
    setReviewRequirement('');
    // 观众审阅默认受众按创作模式预填（用户可在标签框里自由增删改）
    setAudiences([...DEFAULT_AUDIENCES[normalizedCreationMode]]);
    setReviewModalOpen(true);
  };

  const handleConfirmReview = async () => {
    if (reviewMode === 'modify' && !reviewRequirement.trim()) {
      message.warning('请输入修改要求');
      return;
    }
    if (reviewMode === 'audience-review' && audiences.length === 0) {
      message.warning('请至少选择一个目标受众群体');
      return;
    }
    const mode = reviewMode;
    const oldScript = script;
    setReviewModalOpen(false);
    const result = await reviewScript(
      mode,
      mode === 'modify' ? reviewRequirement.trim() : undefined,
      mode === 'audience-review' ? audiences : undefined,
    );
    if (!result) return;
    // mode=review / audience-review 时返回 { report, characterSuggestions }，弹窗展示
    if (mode !== 'modify') {
      const reviewResult = result as { report?: string; characterSuggestions?: CharacterRevisionSuggestions };
      setReportIsAudience(mode === 'audience-review');
      setReviewReport(reviewResult.report || String(result));
      setCharacterSuggestions(reviewResult.characterSuggestions || null);
    } else {
      // mode=modify 时返回 { script, summary }，先展示差异对比，确认后才应用
      const modified = result as { script: string; summary?: string };
      setPendingDiff({
        oldScript,
        newScript: modified.script,
        newSummary: modified.summary,
      });
    }
  };

  // 按校验报告的建议直接修改剧本（报告作为修改要求走 modify 流程）
  const handleApplyReviewSuggestions = async () => {
    if (!reviewReport) return;
    const report = reviewReport;
    const oldScript = script;
    setReviewReport(null);
    setCharacterSuggestions(null);
    const modified = await reviewScript(
      'modify',
      `请根据以下校验审阅报告中的问题清单和修改建议，对剧本进行修改：\n\n${report}`,
    );
    if (modified) {
      // 展示差异对比，确认后才应用
      const m = modified as { script: string; summary?: string };
      setPendingDiff({ oldScript, newScript: m.script, newSummary: m.summary });
    }
  };

  // 一键补充校验报告检测出的缺失角色
  const handleCompleteMissingCharacters = async () => {
    const missing = characterSuggestions?.missingCharacters;
    if (!missing?.length) return;
    setIsApplyingCharacterSuggestions(true);
    try {
      const added = await completeMissingCharacters(missing);
      if (added > 0) {
        setCharacterSuggestions((prev) =>
          prev ? { ...prev, missingCharacters: [] } : prev,
        );
      }
    } finally {
      setIsApplyingCharacterSuggestions(false);
    }
  };

  // 一键应用校验报告检测出的角色改名建议（跨年龄段桶自动改名）
  const handleApplyCharacterRenames = async () => {
    const renames = characterSuggestions?.renames;
    if (!renames?.length) return;
    setIsApplyingCharacterSuggestions(true);
    try {
      const applied = await applyCharacterRenames(renames);
      if (applied > 0) {
        setCharacterSuggestions((prev) =>
          prev ? { ...prev, renames: [] } : prev,
        );
      }
    } finally {
      setIsApplyingCharacterSuggestions(false);
    }
  };

  // 确认应用修改后的剧本
  const handleConfirmApplyDiff = async () => {
    if (!pendingDiff) return;
    setIsApplyingDiff(true);
    try {
      await applyModifiedScript(pendingDiff.newScript, pendingDiff.newSummary);
      setPendingDiff(null);
    } finally {
      setIsApplyingDiff(false);
    }
  };

  // 差异对比数据（修改成功后暂存的新旧剧本）
  const diffLines = pendingDiff
    ? diffScriptLines(pendingDiff.oldScript, pendingDiff.newScript)
    : [];
  const addedCount = diffLines.filter((l) => l.type === 'add').length;
  const deletedCount = diffLines.filter((l) => l.type === 'del').length;
  const collapsedDiffItems = collapseUnchangedLines(diffLines);

  return (
    <>
      <Button
        size="small"
        disabled={disabled}
        onClick={handleOpenReviewModal}
        loading={isReviewingScript}
        icon={<ClipboardCheck size={12} />}
        className="text-text-muted hover:text-accent-primary"
      >
        校验修改剧本
      </Button>

      {/* 校验/修改剧本选择弹窗 */}
      <Modal
        title="校验修改剧本"
        open={reviewModalOpen}
        onOk={handleConfirmReview}
        onCancel={() => setReviewModalOpen(false)}
        okText={reviewMode === 'modify' ? '开始修改' : reviewMode === 'audience-review' ? '开始审阅' : '开始校验'}
        cancelText="取消"
        confirmLoading={isReviewingScript}
        destroyOnHidden
      >
        <div className="space-y-4 py-2">
          <Radio.Group
            value={reviewMode}
            onChange={(e) => setReviewMode(e.target.value)}
            options={[
              { value: 'review', label: '校验审阅' },
              { value: 'audience-review', label: '观众审阅' },
              { value: 'modify', label: '修改剧本' },
            ]}
            optionType="button"
            buttonStyle="solid"
          />
          {reviewMode === 'review' ? (
            <p className="text-sm text-text-muted">
              根据故事梗概对当前剧本进行合理性二次校验审阅，输出审阅报告（梗概一致性、剧情逻辑、人物一致性、节奏、合规等）。
            </p>
          ) : reviewMode === 'audience-review' ? (
            <div className="space-y-2">
              <p className="text-sm text-text-muted">
                选择本剧本的目标受众群体，将构建对应的观众 agent 以观众视角审阅剧本（{normalizedCreationMode === 'drama' ? '追看意愿、爽点、弃剧风险' : normalizedCreationMode === 'story' ? '沉浸感、可信度、出戏点、余味' : '有没有被情绪包围、看不看得下去、余味'}），并汇总修改意见。
              </p>
              <Select
                mode="tags"
                value={audiences}
                onChange={setAudiences}
                placeholder="选择或输入目标受众群体，如：都市职场女性"
                options={AUDIENCE_PRESETS.map((a) => ({ value: a, label: a }))}
                allowClear
                tokenSeparators={[',', '，']}
                maxTagCount="responsive"
                className="w-full"
                style={{ width: '100%' }}
              />
            </div>
          ) : (
            <div className="space-y-2">
              <p className="text-sm text-text-muted">
                按你填写的修改要求对当前剧本进行修改，修改完成后会展示新旧剧本差异，确认后才替换当前剧本。
              </p>
              <TextArea
                value={reviewRequirement}
                onChange={(e) => setReviewRequirement(e.target.value)}
                autoSize={{ minRows: 3, maxRows: 6 }}
                placeholder="请输入修改要求，例如：把第二幕的冲突加强，让女主更主动..."
                maxLength={500}
                showCount
              />
            </div>
          )}
        </div>
      </Modal>

      {/* 校验审阅/观众审阅报告展示弹窗 */}
      <Modal
        title={reportIsAudience ? '观众审阅报告' : '剧本校验审阅报告'}
        open={reviewReport !== null}
        onCancel={() => { setReviewReport(null); setCharacterSuggestions(null); }}
        footer={
          <div className="flex flex-wrap justify-end gap-2">
            {characterSuggestions?.missingCharacters?.length ? (
              <Button
                type="primary"
                ghost
                loading={isApplyingCharacterSuggestions}
                onClick={handleCompleteMissingCharacters}
              >
                补充缺失角色（{characterSuggestions.missingCharacters.length}）
              </Button>
            ) : null}
            {characterSuggestions?.renames?.length ? (
              <Button
                loading={isApplyingCharacterSuggestions}
                onClick={handleApplyCharacterRenames}
              >
                应用角色改名（{characterSuggestions.renames.length}）
              </Button>
            ) : null}
            <Button onClick={() => { setReviewReport(null); setCharacterSuggestions(null); }}>
              关闭
            </Button>
            <Button
              type="primary"
              loading={isReviewingScript}
              onClick={handleApplyReviewSuggestions}
              className="bg-gradient-to-r from-accent-primary to-accent-secondary border-0"
            >
              按建议修改剧本
            </Button>
          </div>
        }
        width={720}
      >
        <div className="max-h-[60vh] overflow-y-auto whitespace-pre-wrap text-sm leading-relaxed text-text-secondary py-2">
          {reviewReport}
        </div>
      </Modal>

      {/* 修改差异对比弹窗：确认后才应用新剧本（空白/蒙层点击不关闭，防误触丢失修改结果） */}
      <Modal
        title="剧本修改差异对比"
        open={pendingDiff !== null}
        onCancel={(e) => {
          // 防空白误关双保险:事件源在弹窗面板(.ant-modal-container)之外 = 蒙层/空白点击,直接忽略;
          // 右上角 X、Esc、footer 按钮等显式关闭不受影响(antd6 mask.closable 已设 false,此为运行时兜底)
          const el = e.target as HTMLElement | null;
          if (el && typeof el.closest === 'function' && !el.closest('.ant-modal-container')) return;
          if (!isApplyingDiff) setPendingDiff(null);
        }}
        footer={
          <div className="flex justify-end gap-2">
            <Button onClick={() => setPendingDiff(null)} disabled={isApplyingDiff}>
              放弃修改
            </Button>
            <Button
              type="primary"
              loading={isApplyingDiff}
              onClick={handleConfirmApplyDiff}
              className="bg-gradient-to-r from-accent-primary to-accent-secondary border-0"
            >
              确认修改
            </Button>
          </div>
        }
        width={860}
        mask={{ closable: false }}
      >
        <div className="py-2 space-y-3">
          {/* 故事梗概同步修改预览：确认后与剧本一同应用 */}
          {pendingDiff?.newSummary?.trim() ? (
            <details className="rounded-lg border border-accent-primary/30 bg-accent-primary/5" open>
              <summary className="px-3 py-1.5 text-xs font-medium text-accent-primary cursor-pointer select-none">
                故事梗概已同步修改（应用后更新）
              </summary>
              <div className="px-3 pb-2 max-h-40 overflow-y-auto text-xs leading-relaxed text-text-secondary whitespace-pre-wrap">
                {pendingDiff.newSummary}
              </div>
            </details>
          ) : null}
          <div className="flex items-center gap-4 text-xs">
            <span className="text-text-muted">共 {addedCount + deletedCount} 行变更：</span>
            <span className="text-green-500">+ {addedCount} 行新增</span>
            <span className="text-red-500">- {deletedCount} 行删除</span>
          </div>
          <div className="max-h-[60vh] overflow-y-auto rounded-lg border border-border font-mono text-xs leading-relaxed">
            {collapsedDiffItems.map((item, index) => {
              if (item.type === 'collapsed') {
                return (
                  <div
                    key={index}
                    className="px-3 py-1 text-center text-text-muted bg-bg-tertiary/60 select-none"
                  >
                    ⋯ {item.collapsedCount} 行未变更 ⋯
                  </div>
                );
              }
              if (item.type === 'add') {
                return (
                  <div key={index} className="px-3 py-0.5 bg-green-500/10 text-green-500 whitespace-pre-wrap break-all">
                    + {item.text}
                  </div>
                );
              }
              if (item.type === 'del') {
                return (
                  <div key={index} className="px-3 py-0.5 bg-red-500/10 text-red-500 line-through whitespace-pre-wrap break-all">
                    - {item.text}
                  </div>
                );
              }
              return (
                <div key={index} className="px-3 py-0.5 text-text-muted whitespace-pre-wrap break-all">
                  {'  '}{item.text}
                </div>
              );
            })}
          </div>
        </div>
      </Modal>
    </>
  );
};
