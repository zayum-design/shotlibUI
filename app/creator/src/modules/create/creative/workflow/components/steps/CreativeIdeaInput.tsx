/**
 * 创意模块 step1：创意输入面板
 *
 * 交互流程：选择短视频类型 → 子类型 → 时长档 → 目标平台 → （可选）热门创意一键填入 →
 * 输入主题 → 选择文本模型 → 生成创意脚本。
 * 生成成功后 script/summary 写入 workflowStore 并自动跳到 step2（剧本编辑），
 * 后续分解/分镜/合成链路零改动复用 drama。
 *
 * 零干扰原则：本组件为 creative 目录新文件，drama 的 ScriptInput 不做任何修改。
 */
import React from 'react';
import { Button, Input, Select, Tooltip } from 'antd';
import { Lightbulb, Sparkles, Wand2 } from 'lucide-react';
import { useCreativeVideoTypes } from '../../hooks/useCreativeVideoTypes';
import { useCreativeStore } from '../../stores/creativeStore';
import { useWorkflowStore } from '@/modules/create/drama/workflow/stores/workflowStore';
import { ScriptDeepThinkingSwitch } from '@/modules/create/drama/workflow/components/steps/ScriptInput';
import { ModelPriceTag } from '@/shared/utils/modelPrice';

interface CreativeIdeaInputProps {
  onStepChange: (step: number) => void;
}

export const CreativeIdeaInput: React.FC<CreativeIdeaInputProps> = ({ onStepChange }) => {
  const { data, loading } = useCreativeVideoTypes();
  const {
    videoType, subType, durationTier, platform, topic, isGeneratingIdea,
    setVideoType, setSubType, setDurationTier, setPlatform, setTopic, generateCreativeIdea,
  } = useCreativeStore();
  // 文本模型选择与 drama 共用 workflowStore（纯读写已有状态，不修改 drama 文件）
  const { textModel, textModels, setTextModel, script } = useWorkflowStore();

  const types = data?.types || [];
  const platforms = data?.platforms || [];
  const selectedType = types.find((t) => t.id === videoType);
  // 时长档按所选类型的 supportedDurations 过滤
  const durationTiers = (data?.durationTiers || []).filter((d) =>
    selectedType ? selectedType.supportedDurations.includes(d.id) : true,
  );

  const handleGenerate = async () => {
    const ok = await generateCreativeIdea();
    if (ok) {
      onStepChange(1);
    }
  };

  return (
    <div className="space-y-6">
      {/* 短视频类型卡片 */}
      <div>
        <label className="flex items-center text-sm font-medium text-text-secondary mb-3">
          <Wand2 size={16} className="mr-2 text-accent-secondary" />
          选择短视频类型
        </label>
        {loading ? (
          <div className="text-sm text-text-muted">加载类型预设中...</div>
        ) : (
          <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
            {types.map((t) => {
              const isSelected = t.id === videoType;
              return (
                <button
                  key={t.id}
                  type="button"
                  onClick={() => setVideoType(t)}
                  className={`
                    relative flex items-start gap-3 p-4 rounded-xl border text-left transition-all
                    ${isSelected
                      ? 'border-accent-primary bg-accent-primary/5 shadow-sm'
                      : 'border-border/60 bg-bg-secondary hover:border-accent-primary/40 hover:bg-bg-tertiary/30'
                    }
                  `}
                >
                  <span className="text-2xl leading-none mt-0.5">{t.icon}</span>
                  <span className="flex-1 min-w-0">
                    <span className="block font-medium text-text-primary">{t.name}</span>
                    <span className="block text-xs text-text-muted mt-1 line-clamp-2">{t.description}</span>
                  </span>
                </button>
              );
            })}
          </div>
        )}
      </div>

      {/* 子类型 pills（选中类型后展示） */}
      {selectedType && selectedType.subTypes.length > 0 && (
        <div>
          <label className="block text-sm font-medium text-text-secondary mb-3">子类型</label>
          <div className="flex flex-wrap gap-2">
            {selectedType.subTypes.map((s) => {
              const isSelected = s.id === subType;
              return (
                <button
                  key={s.id}
                  type="button"
                  onClick={() => setSubType(s.id)}
                  className={`
                    px-3 py-1.5 rounded-full border text-sm transition-all duration-200
                    ${isSelected
                      ? 'bg-accent-secondary/20 border-accent-secondary text-accent-secondary'
                      : 'bg-bg-tertiary border-border text-text-muted hover:border-border-active'
                    }
                  `}
                >
                  {s.name}
                </button>
              );
            })}
          </div>
        </div>
      )}

      {/* 时长档 pills */}
      {selectedType && durationTiers.length > 0 && (
        <div>
          <label className="block text-sm font-medium text-text-secondary mb-3">视频时长</label>
          <div className="flex flex-wrap gap-2">
            {durationTiers.map((d) => {
              const isSelected = d.id === durationTier;
              return (
                <Tooltip key={d.id} title={d.wordCountHint} placement="top">
                  <button
                    type="button"
                    onClick={() => setDurationTier(d.id)}
                    className={`
                      px-3 py-1.5 rounded-full border text-sm transition-all duration-200
                      ${isSelected
                        ? 'bg-accent-secondary/20 border-accent-secondary text-accent-secondary'
                        : 'bg-bg-tertiary border-border text-text-muted hover:border-border-active'
                      }
                    `}
                  >
                    {d.name}
                  </button>
                </Tooltip>
              );
            })}
          </div>
        </div>
      )}

      {/* 目标平台 pills（可选） */}
      {platforms.length > 0 && (
        <div>
          <label className="block text-sm font-medium text-text-secondary mb-3">目标平台（可选）</label>
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              onClick={() => setPlatform('')}
              className={`
                px-3 py-1.5 rounded-full border text-sm transition-all duration-200
                ${platform === ''
                  ? 'bg-accent-secondary/20 border-accent-secondary text-accent-secondary'
                  : 'bg-bg-tertiary border-border text-text-muted hover:border-border-active'
                }
              `}
            >
              不限
            </button>
            {platforms.map((p) => {
              const isSelected = p.id === platform;
              return (
                <button
                  key={p.id}
                  type="button"
                  onClick={() => setPlatform(p.id)}
                  className={`
                    px-3 py-1.5 rounded-full border text-sm transition-all duration-200
                    ${isSelected
                      ? 'bg-accent-secondary/20 border-accent-secondary text-accent-secondary'
                      : 'bg-bg-tertiary border-border text-text-muted hover:border-border-active'
                    }
                  `}
                >
                  {p.name}
                </button>
              );
            })}
          </div>
        </div>
      )}

      {/* 热门创意（选中类型后展示，点击填入主题） */}
      {selectedType && selectedType.hotTopics.length > 0 && (
        <div>
          <label className="flex items-center text-sm font-medium text-text-secondary mb-3">
            <Lightbulb size={16} className="mr-2 text-accent-secondary" />
            热门创意（点击填入）
          </label>
          <div className="flex flex-wrap gap-2">
            {selectedType.hotTopics.map((h, idx) => (
              <Tooltip key={idx} title={h.content} placement="top">
                <button
                  type="button"
                  onClick={() => setTopic(`${h.title}：${h.content}`)}
                  className="px-3 py-1.5 rounded-full border text-sm bg-bg-tertiary border-border text-text-muted hover:border-accent-primary/40 hover:text-accent-primary transition-all"
                >
                  {h.title}
                </button>
              </Tooltip>
            ))}
          </div>
        </div>
      )}

      {/* 创意主题输入 */}
      <div>
        <label className="block text-sm font-medium text-text-secondary mb-2">创意主题 / 方向</label>
        <Input.TextArea
          value={topic}
          onChange={(e) => setTopic(e.target.value)}
          placeholder="一句话描述你的创意：想讲什么产品/现象/故事？例如：为什么越努力越焦虑"
          rows={4}
          maxLength={2000}
          showCount
          className="bg-bg-tertiary border-border"
        />
      </div>

      {/* 底部按钮区域：模型选择 + 生成按钮（与 drama ScriptInput 同布局） */}
      <div className="flex items-center justify-end gap-3 pt-4 border-t border-border max-md:flex-wrap">
        <div className="flex items-center gap-2">
          <span className="text-xs text-text-muted whitespace-nowrap">文本模型:</span>
          <Select
            value={textModel}
            onChange={setTextModel}
            disabled={isGeneratingIdea}
            options={(textModels || []).map((m) => ({
              value: m.id,
              label: (
                <Tooltip title={m.description}>
                  <span>{m.name}</span>
                </Tooltip>
              ),
              disabled: m.disabled,
            }))}
            size="small" popupMatchSelectWidth={false}
          />
          <ModelPriceTag model={(textModels || []).find((m) => m.id === textModel)} />
          {/* 深度思考开关：开启且模型为推理模型时走 SSE 流式（思考过程逐行显示） */}
          <ScriptDeepThinkingSwitch />
        </div>

        <Button
          type="primary"
          size="large"
          onClick={handleGenerate}
          loading={isGeneratingIdea}
          disabled={isGeneratingIdea || !topic.trim()}
          icon={<Sparkles size={18} />}
          className="bg-gradient-to-r from-accent-primary to-accent-secondary border-0"
        >
          {script ? '重新生成创意' : '生成创意脚本'}
        </Button>
      </div>
    </div>
  );
};
