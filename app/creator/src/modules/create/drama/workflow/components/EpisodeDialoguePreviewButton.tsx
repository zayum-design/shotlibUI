import { useRef, useState } from 'react';
import { Button, Modal, Tag, Tooltip } from 'antd';
import { AudioLines, Check, Paperclip, Play, Square, Volume2, Wand2, X } from 'lucide-react';
import { useWorkflowStore } from '../stores/workflowStore';
import { useTaskQueueStore } from '@/shared/stores/taskQueueStore';
import { generateDialogueAudioApi } from '../api/characterApi';
import {
  base64ToBlobUrl,
  buildBatchPrompt,
  extractEpisodeDialogueGroups,
  type EpisodeDialogueGroup,
  type ParsedDialogueCharacter,
  type ReferenceAudio,
} from '../utils/scriptDialogueUtils';
import { ReferenceAudioGenDialog } from './ReferenceAudioGenDialog';
import { message } from '@/shared/utils/message';

interface EpisodeDialoguePreviewButtonProps {
  disabled?: boolean;
}

/** 参考音频大小上限（base64 随请求传输，控制在 3MB 内） */
const REFERENCE_AUDIO_MAX_BYTES = 3 * 1024 * 1024;
/** 官方接口限制：单次生成最多 3 条参考音频（每个片段批次内按出场顺序最多取 3 个有参考的角色） */
const REFERENCE_AUDIO_MAX_COUNT = 3;

/** 读取音频时长（元数据），失败时 reject */
const readAudioDuration = (file: File): Promise<number> =>
  new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const audio = new Audio();
    audio.preload = 'metadata';
    audio.onloadedmetadata = () => {
      URL.revokeObjectURL(url);
      resolve(audio.duration);
    };
    audio.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error('音频解析失败'));
    };
    audio.src = url;
  });

/** 文件 → 纯 base64（不含 data: 前缀） */
const fileToBase64 = (file: File): Promise<string> =>
  new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result || '');
      resolve(result.slice(result.indexOf(',') + 1));
    };
    reader.onerror = () => reject(new Error('文件读取失败'));
    reader.readAsDataURL(file);
  });

/**
 * 「片段对白预览」按钮（含完整弹窗，UI 与剧本对白预览一致）：
 * 对白内容从各片段的分镜中提取（分镜对白 + 分镜提示词中说话角色标记），
 * 生成时按片段分镜分段——一个片段的分镜对白组装一个批次提示词、生成一段连续音频，
 * 全部片段按顺序生成后连续播放（替代剧本侧按对话字数分批的方式）。
 */
export const EpisodeDialoguePreviewButton: React.FC<EpisodeDialoguePreviewButtonProps> = ({ disabled }) => {
  const { episodes, characters, textModel, textModels, summary } = useWorkflowStore();

  const [open, setOpen] = useState(false);
  const [groups, setGroups] = useState<EpisodeDialogueGroup[]>([]);
  const [parsedCharacters, setParsedCharacters] = useState<ParsedDialogueCharacter[]>([]);
  // 角色名 → 参考音频（一个角色一个参考音频，生成时以 @音频N 引用其声音）
  const [referenceAudios, setReferenceAudios] = useState<Record<string, ReferenceAudio>>({});
  // 分段生成的对白音频（blob URL 数组，按片段顺序连播；空=未生成）
  const [segmentUrls, setSegmentUrls] = useState<string[]>([]);
  const [isGenerating, setIsGenerating] = useState(false);
  // 生成进度（当前片段/总片段）
  const [genProgress, setGenProgress] = useState({ done: 0, total: 0 });
  const [isPlaying, setIsPlaying] = useState(false);
  // 当前播放的片段（从 1 起；0=未播放）
  const [playingSegment, setPlayingSegment] = useState(0);

  const generateSeqRef = useRef(0);
  const playSeqRef = useRef(0);
  const audioElRef = useRef<HTMLAudioElement | null>(null);
  const segmentUrlsRef = useRef<string[]>([]);
  const refAudioElRef = useRef<HTMLAudioElement | null>(null); // 参考音频试听（与对白连播独立）

  // ============ 参考音频 AI 生成（弹窗逻辑见 ReferenceAudioGenDialog） ============

  const [refGenOpen, setRefGenOpen] = useState(false);

  const handleOpenRefGen = () => {
    if (parsedCharacters.length === 0) return;
    setRefGenOpen(true);
  };

  /** 全部应用：写入各角色参考音频（对白生成即使用其声音） */
  const handleApplyRefs = (refs: Record<string, ReferenceAudio>) => {
    setReferenceAudios(refs);
    setRefGenOpen(false);
    message.success('已应用参考音频');
  };

  // ============ 分段连播控制 ============

  const stopPlay = () => {
    playSeqRef.current++;
    audioElRef.current?.pause();
    audioElRef.current = null;
    setIsPlaying(false);
    setPlayingSegment(0);
  };

  /** 从第 start 段开始连续播放（段间自动衔接，播放完全部自动停止） */
  const playFromSegment = (start: number) => {
    stopPlay();
    const seq = playSeqRef.current;
    const playSegment = (i: number) => {
      if (seq !== playSeqRef.current) return;
      const urls = segmentUrlsRef.current;
      if (i >= urls.length) {
        setIsPlaying(false);
        setPlayingSegment(0);
        return;
      }
      const audio = new Audio(urls[i]);
      audioElRef.current = audio;
      setIsPlaying(true);
      setPlayingSegment(i + 1);
      audio.onended = () => playSegment(i + 1);
      audio.onerror = () => playSegment(i + 1);
      audio.play().catch((err) => {
        // 生成完成后的自动播放不在用户手势上下文，可能被浏览器自动播放策略拦截
        setIsPlaying(false);
        setPlayingSegment(0);
        if (err?.name === 'NotAllowedError') {
          message.info('音频已生成，请点击「播放」按钮试听');
        }
      });
    };
    playSegment(start);
  };

  // ============ 参考音频 ============

  /** 上传角色参考音频：校验格式/大小/时长（2-30秒）后暂存 base64 */
  const handleReferenceUpload = async (name: string, file: File) => {
    const isSupported = /mpeg|mp3|wav|x-wav|wave/.test(file.type) || /\.(mp3|wav)$/i.test(file.name);
    if (!isSupported) {
      message.error('参考音频仅支持 MP3 / WAV 格式');
      return;
    }
    if (file.size > REFERENCE_AUDIO_MAX_BYTES) {
      message.error('参考音频不能超过 3MB（建议 10-30 秒的片段）');
      return;
    }
    try {
      const duration = await readAudioDuration(file);
      if (!Number.isFinite(duration) || duration < 2 || duration > 30) {
        message.error(`参考音频时长需在 2-30 秒之间（当前 ${Number.isFinite(duration) ? `${duration.toFixed(1)} 秒` : '无法读取'}）`);
        return;
      }
      const base64 = await fileToBase64(file);
      // 替换旧参考时释放其 objectUrl
      const old = referenceAudios[name];
      if (old) URL.revokeObjectURL(old.objectUrl);
      setReferenceAudios((prev) => ({
        ...prev,
        [name]: { base64, fileName: file.name, objectUrl: URL.createObjectURL(file) },
      }));
      message.success(`已为「${name}」设置参考音频，该角色对白将使用此声音`);
    } catch {
      message.error('参考音频解析失败，请更换文件');
    }
  };

  /** 移除角色参考音频（该角色回退到按简介描述声线） */
  const handleReferenceRemove = (name: string) => {
    setReferenceAudios((prev) => {
      const next = { ...prev };
      const removed = next[name];
      if (removed) URL.revokeObjectURL(removed.objectUrl);
      delete next[name];
      return next;
    });
  };

  /** 试听参考音频 */
  const handleReferencePreview = (name: string) => {
    const ref = referenceAudios[name];
    if (!ref) return;
    refAudioElRef.current?.pause();
    const audio = new Audio(ref.objectUrl);
    refAudioElRef.current = audio;
    audio.play().catch(() => message.error('参考音频播放失败'));
  };

  // ============ 释放资源 ============

  const releaseAudio = () => {
    segmentUrlsRef.current.forEach((url) => URL.revokeObjectURL(url));
    segmentUrlsRef.current = [];
    setSegmentUrls([]);
    setGenProgress({ done: 0, total: 0 });
    stopPlay();
  };

  const handleClose = () => {
    generateSeqRef.current++; // 中止进行中的生成
    setIsGenerating(false);
    releaseAudio();
    setOpen(false);
  };

  const handleOpen = () => {
    const { groups: gs, characters: pc } = extractEpisodeDialogueGroups(episodes || [], characters || []);
    if (gs.length === 0) {
      message.warning('未在各片段的分镜中提取到对白');
      return;
    }
    setGroups(gs);
    setParsedCharacters(pc);
    setOpen(true);
    releaseAudio();
  };

  // ============ 按片段分批生成 ============

  /**
   * 按片段分镜组装批次：一个片段 = 一批 = 一段连续音频。
   * 每批参考音频取本片段内设置参考的出场角色（按首次出现顺序，最多 3 条）。
   * 注意：实测 seed-audio-1.0 多参考时 @音频N 绑定错乱（稳定倒序），
   * 此处按倒序编号引用（第 i 条参考编号为 @音频(N+1-i)）予以抵消，单参考时不受影响。
   */
  const buildEpisodeBatches = () => {
    return groups.map((g) => {
      const refNames: string[] = [];
      for (const d of g.lines) {
        if (referenceAudios[d.name] && !refNames.includes(d.name) && refNames.length < REFERENCE_AUDIO_MAX_COUNT) {
          refNames.push(d.name);
        }
      }
      const refSlotByName = new Map<string, number>(
        refNames.map((n, i) => [n, refNames.length - i]),
      );
      return {
        prompt: buildBatchPrompt(g.lines, parsedCharacters, refSlotByName),
        refBase64s: refNames.map((n) => referenceAudios[n].base64),
      };
    });
  };

  /**
   * 按片段顺序串行生成全部片段对白语音：每个片段的分镜对白组装一个批次提示词
   * （本片段出场角色声音定义 + 逐句对白，参考音频角色用 @音频N 引用），
   * 生成后按片段顺序连续播放。
   */
  const handleGenerate = async () => {
    if (groups.length === 0) return;

    const batches = buildEpisodeBatches();
    const totalLines = groups.reduce((sum, g) => sum + g.lines.length, 0);

    stopPlay();
    const seq = ++generateSeqRef.current;
    releaseAudio();
    setIsGenerating(true);
    setGenProgress({ done: 0, total: batches.length });
    // 接入生成历史任务队列（与其他 AI 任务同一通道；所有片段共用一个任务）
    const { addTask, completeTask, failTask } = useTaskQueueStore.getState();
    const taskId = addTask({
      type: 'dialogue-audio',
      name: `片段对白语音（${totalLines} 条对白，${batches.length} 个片段）`,
      status: 'running',
      prompt: batches[0].prompt.slice(0, 200),
      modelVariant: 'seed-audio-1.0',
    });

    const urls: string[] = [];
    let firstError: string | null = null;
    for (let i = 0; i < batches.length; i++) {
      if (seq !== generateSeqRef.current) return; // 已中止（关闭弹窗/重新生成）
      try {
        const res = await generateDialogueAudioApi({
          scriptPrompt: batches[i].prompt,
          referenceAudios: batches[i].refBase64s,
        });
        if (seq !== generateSeqRef.current) return;
        if (res.success && res.data?.audioBase64) {
          urls.push(base64ToBlobUrl(res.data.audioBase64));
          segmentUrlsRef.current = [...urls];
          setSegmentUrls([...urls]);
        } else {
          firstError = res.error || '未知错误';
          break; // 失败即中断后续片段，已生成的片段可播放
        }
      } catch (e) {
        if (seq !== generateSeqRef.current) return;
        firstError = (e instanceof Error && e.message) || '网络异常';
        break;
      }
      setGenProgress({ done: i + 1, total: batches.length });
    }

    if (seq !== generateSeqRef.current) return;
    setIsGenerating(false);

    if (urls.length === batches.length) {
      message.success(`已按 ${batches.length} 个片段全部生成对白语音`);
      completeTask(taskId, { text: '对白语音已生成' });
      // 全部完成自动连续播放（被浏览器拦截时会提示手动播放）
      playFromSegment(0);
    } else if (urls.length > 0) {
      message.warning(`第 ${urls.length + 1} 个片段生成失败：${firstError}，前 ${urls.length} 个片段已生成可播放`, 6);
      failTask(taskId, firstError || '部分片段生成失败');
    } else {
      message.error(`对白语音生成失败：${firstError || '未知错误'}`, 6);
      failTask(taskId, firstError || '未知错误');
    }
  };

  /**
   * 生成/播放（智能）：已生成直接连续播放；未生成则先生成（完成后自动播放）；
   * 播放中点击即停止
   */
  const handlePlayAll = () => {
    if (isPlaying) {
      stopPlay();
      return;
    }
    if (segmentUrls.length > 0) {
      playFromSegment(0);
      return;
    }
    // 未生成：走生成流程（handleGenerate 完成后会自动连续播放）
    void handleGenerate();
  };

  const totalLines = groups.reduce((sum, g) => sum + g.lines.length, 0);

  return (
    <>
      <Button
        size="small"
        disabled={disabled}
        onClick={handleOpen}
        icon={<AudioLines size={12} />}
        className="text-text-muted hover:text-accent-primary"
      >
        对白预览
      </Button>

      <Modal
        title="片段对白预览"
        open={open}
        onCancel={handleClose}
        width={860}
        mask={{ closable: false }}
        keyboard={false}
        footer={
          <div className="flex items-center justify-between">
            <span className="text-xs text-text-muted">
              {totalLines > 0
                ? isGenerating
                  ? `正在生成对白语音（片段 ${Math.min(genProgress.done + 1, genProgress.total)}/${genProgress.total}）...`
                  : segmentUrls.length > 0
                    ? `已生成 ${segmentUrls.length} 段音频（按片段分段），点击片段按钮试听`
                    : `共 ${groups.length} 个片段、${totalLines} 条对白，按片段分镜分段生成`
                : ''}
            </span>
            <div className="flex items-center gap-2">
              <Button onClick={handleClose}>关闭</Button>
              <Button
                type="primary"
                onClick={handlePlayAll}
                loading={isGenerating}
                disabled={totalLines === 0}
                icon={isPlaying ? <Square size={14} /> : <Play size={14} />}
                className="bg-gradient-to-r from-accent-primary to-accent-secondary border-0"
              >
                {isPlaying ? '停止播放' : isGenerating ? '生成中...' : segmentUrls.length > 0 ? '播放' : '生成并播放'}
              </Button>
            </div>
          </div>
        }
      >
        <div className="space-y-4 py-2">
          {/* 角色简介区：可上传/AI 生成参考音频（每次生成最多携带 3 条），其余按简介描述声线 */}
          <div>
            <div className="flex items-center justify-between mb-2 max-md:flex-wrap max-md:gap-1">
              <span className="text-sm font-medium text-text-secondary">
                角色简介
                <span className="ml-2 text-xs text-text-muted">
                  按片段分镜分段生成整段对白（标准普通话）；上传或 AI 生成参考音频的角色将使用参考声音（每次生成最多携带 {REFERENCE_AUDIO_MAX_COUNT} 条）
                </span>
              </span>
              <Button
                type="text"
                size="small"
                icon={<Wand2 size={13} />}
                onClick={handleOpenRefGen}
                disabled={parsedCharacters.length === 0 || isGenerating}
                className="text-text-muted hover:text-accent-primary"
              >
                参考音频生成
              </Button>
            </div>
            {parsedCharacters.length === 0 ? (
              <div className="px-3 py-6 text-center text-sm text-text-muted">
                未在各片段中解析到对白角色
              </div>
            ) : (
              <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
                {parsedCharacters.map((c) => {
                  const ref = referenceAudios[c.name];
                  return (
                    <div
                      key={c.name}
                      className="px-3 py-2 rounded-lg bg-bg-tertiary border border-border min-w-0"
                    >
                      <div className="flex items-center gap-2 flex-wrap">
                        <span className="text-sm font-medium text-text-primary">{c.name}</span>
                        {c.gender && (
                          <span className="text-xs text-text-muted">{c.gender}·{c.lineCount}句</span>
                        )}
                        {!c.gender && (
                          <span className="text-xs text-text-muted">{c.lineCount}句</span>
                        )}
                        {ref ? (
                          <span className="flex items-center gap-1">
                            <Tooltip title={ref.fileName}>
                              <Tag color="green" className="text-xs px-1.5 py-0 mr-0 max-w-[110px] truncate">
                                📎 {ref.fileName}
                              </Tag>
                            </Tooltip>
                            <Tooltip title="试听参考音频">
                              <button
                                type="button"
                                onClick={() => handleReferencePreview(c.name)}
                                className="w-5 h-5 rounded-md border border-border text-text-muted hover:text-accent-primary hover:border-accent-primary flex items-center justify-center transition-colors"
                              >
                                <Volume2 size={12} />
                              </button>
                            </Tooltip>
                            <Tooltip title="移除参考音频（回退到按简介描述声线）">
                              <button
                                type="button"
                                onClick={() => handleReferenceRemove(c.name)}
                                className="w-5 h-5 rounded-md border border-border text-text-muted hover:text-red-500 hover:border-red-500 flex items-center justify-center transition-colors"
                              >
                                <X size={12} />
                              </button>
                            </Tooltip>
                          </span>
                        ) : null}
                        {/* 上传/更换参考音频 */}
                        <Tooltip title="上传参考音频（MP3/WAV，2-30 秒）：该角色对白将使用此声音生成">
                          <label className="cursor-pointer inline-flex items-center gap-0.5 text-xs text-text-muted hover:text-accent-primary transition-colors">
                            <Paperclip size={12} />
                            {ref ? '更换' : '参考音频'}
                            <input
                              type="file"
                              accept=".mp3,.wav,audio/mpeg,audio/wav,audio/x-wav"
                              className="hidden"
                              onChange={(e) => {
                                const file = e.target.files?.[0];
                                e.target.value = '';
                                if (file) void handleReferenceUpload(c.name, file);
                              }}
                            />
                          </label>
                        </Tooltip>
                      </div>
                      {c.description && (
                        <Tooltip title={c.description} placement="top">
                          <div className="mt-1 text-xs text-text-muted leading-relaxed truncate cursor-default">
                            {c.description}
                          </div>
                        </Tooltip>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          {/* 对白列表区（按片段分组，每个片段一批生成） */}
          <div>
            <div className="text-sm font-medium text-text-secondary mb-2">
              对白列表
              <span className="ml-2 text-xs text-text-muted">
                共 {totalLines} 条，按片段分镜分段生成（每个片段的分镜对白生成一段连续音频）
              </span>
            </div>
            <div className="max-h-[40vh] overflow-y-auto rounded-lg border border-border divide-y divide-border/50">
              {groups.length === 0 ? (
                <div className="px-3 py-6 text-center text-sm text-text-muted">
                  未在各片段中解析到对白
                </div>
              ) : (
                groups.map((g, gi) => (
                  <div key={g.episodeId}>
                    <div className="px-3 py-1.5 bg-bg-tertiary text-xs font-medium text-text-muted sticky top-0 flex items-center justify-between gap-2">
                      <span className="truncate">
                        片段{gi + 1}{g.episodeTitle ? ` · ${g.episodeTitle}` : ''}（{g.lines.length} 条）
                      </span>
                      {/* 该片段的音频播放按钮：生成后出现在片段名右侧，生成完毕带绿色 ✓；
                          点击从该片段开始连续播放（播放中再点停止） */}
                      <button
                        key={gi}
                        type="button"
                        disabled={isGenerating || !segmentUrls[gi]}
                        onClick={() => (playingSegment === gi + 1 ? stopPlay() : playFromSegment(gi))}
                        className={`
                          flex-shrink-0 px-2 py-0.5 rounded-full border text-xs transition-colors inline-flex items-center gap-1
                          ${playingSegment === gi + 1
                            ? 'bg-accent-primary/20 border-accent-primary text-accent-primary'
                            : segmentUrls[gi]
                              ? 'border-border text-text-secondary hover:border-accent-primary/50 hover:text-accent-primary'
                              : 'border-border/60 text-text-muted/50 cursor-not-allowed'}
                          ${isGenerating ? 'opacity-50 cursor-not-allowed' : ''}
                        `}
                      >
                        {playingSegment === gi + 1 ? <Square size={12} /> : <Play size={12} />}
                        片段{gi + 1}
                        {segmentUrls[gi] && (
                          <span className="text-green-500" title="该片段音频已生成">
                            <Check size={12} />
                          </span>
                        )}
                      </button>
                    </div>
                    {g.lines.map((d, i) => (
                      <div key={i} className="flex items-center gap-3 px-3 py-2">
                        <span className="text-xs text-text-muted w-8 flex-shrink-0 text-right">
                          {i + 1}
                        </span>
                        <span className="text-xs font-medium text-accent-primary flex-shrink-0 max-w-[120px] truncate">
                          {d.name}
                        </span>
                        <span className="text-sm text-text-secondary flex-1 min-w-0 truncate">
                          {d.text}
                        </span>
                      </div>
                    ))}
                  </div>
                ))
              )}
            </div>
          </div>
        </div>
      </Modal>

      {/* 参考音频生成 dialog：每角色可编辑提示词（声音描述+一句台词），单个/批量生成，
          生成结果暂存，点「全部应用」后才写入各角色参考音频 */}
      <ReferenceAudioGenDialog
        open={refGenOpen}
        characters={parsedCharacters}
        dialogues={groups.flatMap((g) => g.lines)}
        textModel={textModel}
        textModels={textModels}
        summary={summary}
        appliedRefs={referenceAudios}
        onClose={() => setRefGenOpen(false)}
        onApply={handleApplyRefs}
      />
    </>
  );
};
