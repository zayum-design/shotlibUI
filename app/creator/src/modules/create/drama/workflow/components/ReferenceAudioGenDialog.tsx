import { useEffect, useRef, useState } from 'react';
import { Button, Input, Modal, Select, Spin, Tooltip } from 'antd';
import { Volume2, Wand2 } from 'lucide-react';
import { useTaskQueueStore } from '@/shared/stores/taskQueueStore';
import { generateDialogueAudioApi, generateVoicePromptsApi } from '../api/characterApi';
import {
  base64ToBlobUrl,
  buildVoiceDescription,
  type ParsedDialogueCharacter,
  type ParsedDialogueLine,
  type ReferenceAudio,
} from '../utils/scriptDialogueUtils';
import { message } from '@/shared/utils/message';

export type { ReferenceAudio };

/** 文本大模型选项（与 workflowStore 的 ModelConfig 结构兼容） */
export interface TextModelOption {
  id: string;
  name: string;
  description?: string;
  disabled?: boolean;
}

interface ReferenceAudioGenDialogProps {
  open: boolean;
  /** 出场角色（含简介/性别/台词摘录） */
  characters: ParsedDialogueCharacter[];
  /** 全部对白（规则版提示词取该角色的真实台词） */
  dialogues: ParsedDialogueLine[];
  /** 默认文本大模型（未手动选择时用于 AI 生成提示词） */
  textModel: string;
  textModels?: TextModelOption[];
  /** 剧情梗概（AI 生成提示词参考） */
  summary?: string;
  /** 已应用的参考音频（展示「已应用」状态） */
  appliedRefs: Record<string, ReferenceAudio>;
  onClose: () => void;
  /** 全部应用：传入合并后的完整参考音频表（旧参考 + 本次新生成） */
  onApply: (refs: Record<string, ReferenceAudio>) => void;
}

/** 官方接口限制：单次生成最多 3 条参考音频 */
const REFERENCE_AUDIO_MAX_COUNT = 3;

/**
 * 参考音频生成 dialog（剧本/片段对白预览共用）：
 * 每角色的可编辑提示词（声音描述+一句台词，预填本地规则版，可用大模型按剧情 AI 生成），
 * 单个/批量生成（seed-audio-1.0 纯文本模式），生成结果暂存，
 * 点「全部应用」后才作为各角色的参考音频（对白生成经 @音频N 引用其声音）。
 */
export const ReferenceAudioGenDialog: React.FC<ReferenceAudioGenDialogProps> = ({
  open,
  characters,
  dialogues,
  textModel,
  textModels,
  summary,
  appliedRefs,
  onClose,
  onApply,
}) => {
  // 每角色的可编辑提示词与生成状态
  const [refPrompts, setRefPrompts] = useState<Record<string, string>>({});
  const [generatingRefs, setGeneratingRefs] = useState<Record<string, boolean>>({});
  const [isBatchGeneratingRefs, setIsBatchGeneratingRefs] = useState(false);
  // 已生成待应用的参考音频（点「全部应用」后才写入角色参考音频）
  const [pendingRefs, setPendingRefs] = useState<Record<string, { base64: string; objectUrl: string }>>({});
  // 音色提示词 AI 生成：模型选择与生成状态
  const [vpModel, setVpModel] = useState<string>('');
  const [isGeneratingPrompts, setIsGeneratingPrompts] = useState(false);

  const refGenSeqRef = useRef(0);
  const refAudioElRef = useRef<HTMLAudioElement | null>(null);

  // 打开时预填规则版提示词（AI 生成由顶部按钮手动触发）
  useEffect(() => {
    if (!open || characters.length === 0) return;
    const prompts: Record<string, string> = {};
    for (const c of characters) {
      const voice = buildVoiceDescription(c);
      // 取该角色台词中字数 ≥6 的最短一句（参考音频建议 2-30 秒；太短的台词声音特征不足），
      // 全部不足 6 字时退回最长的一句，无台词时用兜底句
      const mine = dialogues.filter((d) => d.name === c.name).map((d) => d.text);
      const qualified = mine.filter((t) => t.length >= 6);
      const line =
        (qualified.length > 0
          ? [...qualified].sort((a, b) => a.length - b.length)[0]
          : [...mine].sort((a, b) => b.length - a.length)[0]) || '你好，请听听我的声音。';
      prompts[c.name] = `${voice}，语气贴合台词情绪，说：「${line}」`;
    }
    setRefPrompts(prompts);
    setVpModel((prev) => prev || textModel);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  /**
   * 用选定的大模型按角色设定与剧情生成官方格式音色提示词与示例台词（按钮手动触发）。
   * modelOverride 用于切换模型时立即以新模型重新生成（绕过闭包中的旧 state）。
   */
  const handleAiGeneratePrompts = async (modelOverride?: string) => {
    if (characters.length === 0 || isGeneratingPrompts) return;
    const model = modelOverride || vpModel || textModel;
    setIsGeneratingPrompts(true);
    try {
      const res = await generateVoicePromptsApi(
        characters.map((c) => ({
          name: c.name,
          gender: c.gender,
          description: c.description,
          sampleLines: c.sampleLines,
        })),
        model,
        summary,
      );
      if (res.success && res.data?.prompts?.length) {
        setRefPrompts((prev) => {
          const next = { ...prev };
          for (const p of res.data!.prompts) {
            next[p.name] = `${p.voicePrompt}，语气贴合台词情绪，说：「${p.sampleLine}」`;
          }
          return next;
        });
        message.success(`已用 AI 生成 ${res.data.prompts.length} 个角色的音色提示词`);
      } else {
        message.error(`音色提示词生成失败：${res.error || '未知错误'}`, 5);
      }
    } catch (e) {
      message.error(`音色提示词生成失败：${(e instanceof Error && e.message) || '网络异常'}`, 5);
    } finally {
      setIsGeneratingPrompts(false);
    }
  };

  const discardPendingRefs = () => {
    Object.values(pendingRefs).forEach((p) => URL.revokeObjectURL(p.objectUrl));
    setPendingRefs({});
  };

  const handleClose = () => {
    refGenSeqRef.current++; // 中止批量生成
    setIsBatchGeneratingRefs(false);
    // 有未应用的生成时确认丢弃，避免误关丢成果
    if (Object.keys(pendingRefs).length > 0) {
      Modal.confirm({
        title: '放弃未应用的参考音频？',
        content: `有 ${Object.keys(pendingRefs).length} 个角色已生成但未应用的参考音频，关闭后将丢弃。`,
        okText: '放弃并关闭',
        okButtonProps: { danger: true },
        cancelText: '继续编辑',
        onOk: () => {
          discardPendingRefs();
          onClose();
        },
      });
      return;
    }
    onClose();
  };

  /** 为单个角色生成参考音频（seed-audio-1.0 纯文本模式），成功后暂存待应用 */
  const handleGenerateReference = async (name: string): Promise<boolean> => {
    const prompt = refPrompts[name]?.trim();
    if (!prompt) {
      message.warning('请先填写提示词');
      return false;
    }
    setGeneratingRefs((prev) => ({ ...prev, [name]: true }));
    const { addTask, completeTask, failTask } = useTaskQueueStore.getState();
    const taskId = addTask({
      type: 'dialogue-audio',
      name: `参考音频：${name}`,
      status: 'running',
      prompt: prompt.slice(0, 200),
      modelVariant: 'seed-audio-1.0',
    });
    try {
      const res = await generateDialogueAudioApi({ scriptPrompt: prompt });
      if (res.success && res.data?.audioBase64) {
        const objectUrl = base64ToBlobUrl(res.data.audioBase64);
        setPendingRefs((prev) => {
          const old = prev[name];
          if (old) URL.revokeObjectURL(old.objectUrl);
          return { ...prev, [name]: { base64: res.data!.audioBase64!, objectUrl } };
        });
        message.success(`「${name}」参考音频已生成，点击「全部应用」后生效`);
        completeTask(taskId, { text: '参考音频已生成' });
        return true;
      }
      const err = res.error || '未知错误';
      message.error(`「${name}」参考音频生成失败：${err}`, 5);
      failTask(taskId, err);
      return false;
    } catch (e) {
      const err = (e instanceof Error && e.message) || '网络异常';
      message.error(`「${name}」参考音频生成失败：${err}`, 5);
      failTask(taskId, err);
      return false;
    } finally {
      setGeneratingRefs((prev) => ({ ...prev, [name]: false }));
    }
  };

  /** 批量生成全部角色参考音频（串行；关闭弹窗可中止） */
  const handleGenerateAllRefs = async () => {
    if (characters.length === 0 || isBatchGeneratingRefs) return;
    const seq = ++refGenSeqRef.current;
    setIsBatchGeneratingRefs(true);
    let ok = 0;
    let failed = 0;
    for (const c of characters) {
      if (seq !== refGenSeqRef.current) return; // 已中止
      const success = await handleGenerateReference(c.name);
      if (seq !== refGenSeqRef.current) return;
      if (success) ok++;
      else failed++;
    }
    setIsBatchGeneratingRefs(false);
    if (ok > 0) {
      message.success(`已生成 ${ok} 个角色参考音频${failed > 0 ? `，${failed} 个失败` : ''}，点击「全部应用」后生效`);
    }
  };

  /** 全部应用：把已生成的参考音频正式写入各角色（对白生成即使用其声音），完成后关闭弹窗 */
  const handleApplyAllRefs = () => {
    const pending = pendingRefs;
    const count = Object.keys(pending).length;
    if (count === 0) return;
    const next: Record<string, ReferenceAudio> = { ...appliedRefs };
    for (const [name, p] of Object.entries(pending)) {
      const old = next[name];
      if (old) URL.revokeObjectURL(old.objectUrl);
      next[name] = { base64: p.base64, fileName: 'AI 生成', objectUrl: p.objectUrl };
    }
    refGenSeqRef.current++; // 应用后关闭弹窗并终止可能残留的批量
    setIsBatchGeneratingRefs(false);
    setPendingRefs({});
    onApply(next);
  };

  return (
    <Modal
      title="参考音频生成"
      open={open}
      onCancel={handleClose}
      width={720}
      mask={{ closable: false }}
      keyboard={false}
      footer={
        <div className="flex items-center justify-between">
          <span className="text-xs text-text-muted">
            {isBatchGeneratingRefs
              ? '正在批量生成参考音频...（关闭弹窗可中止）'
              : Object.keys(pendingRefs).length > 0
                ? `${Object.keys(pendingRefs).length} 个角色已生成待应用`
                : `共 ${characters.length} 个角色，生成后点「全部应用」生效`}
          </span>
          <div className="flex items-center gap-2">
            <Button onClick={handleClose}>
              {isBatchGeneratingRefs ? '中止并关闭' : '关闭'}
            </Button>
            <Button
              loading={isBatchGeneratingRefs}
              disabled={characters.length === 0}
              onClick={handleGenerateAllRefs}
              icon={<Wand2 size={14} />}
              className="border-accent-primary/50 text-accent-primary hover:border-accent-primary hover:text-accent-primary"
            >
              批量生成
            </Button>
            <Button
              type="primary"
              disabled={Object.keys(pendingRefs).length === 0 || isBatchGeneratingRefs}
              onClick={handleApplyAllRefs}
              className="bg-gradient-to-r from-accent-primary to-accent-secondary border-0"
            >
              全部应用{Object.keys(pendingRefs).length > 0 ? `（${Object.keys(pendingRefs).length}）` : ''}
            </Button>
          </div>
        </div>
      }
    >
      <div className="space-y-3 py-2 max-h-[60vh] overflow-y-auto">
        {/* 顶部：大模型选择 + AI 生成官方格式音色提示词 */}
        <div className="flex items-center gap-2 flex-wrap px-3 py-2 rounded-lg bg-accent-primary/5 border border-accent-primary/20">
          <span className="text-xs text-text-secondary whitespace-nowrap">大模型:</span>
          <Select
            value={vpModel || textModel}
            onChange={(m) => {
              setVpModel(m);
              // 切换模型后立即以新模型重新生成提示词（模型选择即换即生效）
              void handleAiGeneratePrompts(m);
            }}
            loading={!textModels?.length}
            disabled={isGeneratingPrompts}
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
            className="min-w-[140px]"
          />
          <Button
            size="small"
            type="primary"
            loading={isGeneratingPrompts}
            disabled={characters.length === 0 || isBatchGeneratingRefs}
            onClick={() => void handleAiGeneratePrompts()}
            icon={<Wand2 size={12} />}
            className="bg-gradient-to-r from-accent-primary to-accent-secondary border-0"
          >
            {isGeneratingPrompts ? 'AI 生成中...' : 'AI 生成提示词'}
          </Button>
          <span className="text-xs text-text-muted">按角色设定与剧情生成官方格式提示词与台词</span>
        </div>
        <div className="text-xs text-text-muted leading-relaxed px-1">
          提示词已预填本地规则版，可点击上方「AI 生成提示词」按剧情智能生成，也可直接编辑；
          生成的音频需点击右下角「全部应用」才会作为各角色的参考音频（每次对白生成最多携带 {REFERENCE_AUDIO_MAX_COUNT} 条，按角色出场顺序取用）。
        </div>
        {characters.map((c) => {
          const pending = pendingRefs[c.name];
          const applied = appliedRefs[c.name];
          const generating = !!generatingRefs[c.name];
          // 批量生成期间所有角色的单独生成按钮同步进入 loading
          const busy = generating || isBatchGeneratingRefs;
          return (
            <div key={c.name} className="px-3 py-2.5 rounded-lg bg-bg-tertiary border border-border">
              <div className="flex items-center gap-2 flex-wrap mb-1.5">
                <span className="text-sm font-medium text-text-primary">{c.name}</span>
                {c.gender && <span className="text-xs text-text-muted">{c.gender}性</span>}
                {pending ? (
                  <Tooltip title="已生成待应用（点击试听），点「全部应用」后生效">
                    <button
                      type="button"
                      onClick={() => {
                        refAudioElRef.current?.pause();
                        const audio = new Audio(pending.objectUrl);
                        refAudioElRef.current = audio;
                        audio.play().catch(() => message.error('参考音频播放失败'));
                      }}
                      className="inline-flex items-center gap-1 text-xs text-amber-500 hover:text-accent-primary transition-colors"
                    >
                      <Volume2 size={12} /> 待应用（点击试听）
                    </button>
                  </Tooltip>
                ) : applied ? (
                  <Tooltip title="已应用为该角色参考音频（对白生成将使用此声音），点击试听">
                    <button
                      type="button"
                      onClick={() => {
                        refAudioElRef.current?.pause();
                        const audio = new Audio(applied.objectUrl);
                        refAudioElRef.current = audio;
                        audio.play().catch(() => message.error('参考音频播放失败'));
                      }}
                      className="inline-flex items-center gap-1 text-xs text-green-600 hover:text-accent-primary transition-colors"
                    >
                      <Volume2 size={12} /> 已应用（点击试听）
                    </button>
                  </Tooltip>
                ) : null}
                <Button
                  size="small"
                  loading={busy}
                  disabled={isBatchGeneratingRefs}
                  onClick={() => void handleGenerateReference(c.name)}
                  icon={<Wand2 size={12} />}
                  className="ml-auto text-text-muted hover:text-accent-primary"
                >
                  {busy ? '生成中' : pending || applied ? '重新生成' : '生成'}
                </Button>
              </div>
              {generatingRefs[c.name] ? (
                <div className="flex items-center gap-2 py-2">
                  <Spin size="small" />
                  <span className="text-xs text-text-muted">正在生成「{c.name}」的参考音频...</span>
                </div>
              ) : (
                <Input.TextArea
                  value={refPrompts[c.name] || ''}
                  onChange={(e) =>
                    setRefPrompts((prev) => ({ ...prev, [c.name]: e.target.value }))
                  }
                  autoSize={{ minRows: 2, maxRows: 4 }}
                  className="bg-bg-secondary border-border text-sm"
                  placeholder="角色声音描述 + 台词，如：一位女性角色（28岁，记者），说：「……」"
                  disabled={isBatchGeneratingRefs}
                />
              )}
            </div>
          );
        })}
      </div>
    </Modal>
  );
};
