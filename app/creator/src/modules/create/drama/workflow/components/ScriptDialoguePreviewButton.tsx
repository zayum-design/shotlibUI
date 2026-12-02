import { useRef, useState } from 'react';
import { Button, Modal, Tag, Tooltip } from 'antd';
import { AudioLines, Paperclip, Play, Square, Volume2, Wand2, X } from 'lucide-react';
import { useWorkflowStore } from '../stores/workflowStore';
import { useTaskQueueStore } from '@/shared/stores/taskQueueStore';
import { generateDialogueAudioApi } from '../api/characterApi';
import {
  base64ToBlobUrl,
  buildBatchPrompt,
  parseScriptDialogues,
  type ParsedDialogueLine,
  type ParsedDialogueCharacter,
  type ReferenceAudio,
} from '../utils/scriptDialogueUtils';
import { ReferenceAudioGenDialog } from './ReferenceAudioGenDialog';
import { message } from '@/shared/utils/message';

interface ScriptDialoguePreviewButtonProps {
  disabled?: boolean;
}

/** 参考音频大小上限（base64 随请求传输，控制在 3MB 内） */
const REFERENCE_AUDIO_MAX_BYTES = 3 * 1024 * 1024;
/** 官方接口限制：单次生成最多 3 条参考音频（分批架构下每批只带 1 条，此处为可配参考的角色总数上限） */
const REFERENCE_AUDIO_MAX_COUNT = 3;
/** 单次音频上限 120 秒：按保守语速 2.5 字/秒预估，每批台词 ≤250 字（约 100 秒）留余量。
 *  批提示词为「本批出场角色定义 + 台词」，远低于官方 3000 字符上限 */
const BATCH_MAX_DIALOGUE_CHARS = 250;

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
 * 构建角色→参考音频编号映射（最多 REFERENCE_AUDIO_MAX_COUNT 个，按角色首次出现顺序）。
 * 注意：实测 seed-audio-1.0 多参考时 @音频N 绑定错乱（稳定倒序），单参考正确，
 * 因此每批请求只携带一条参考（编号恒为 @音频1），见 buildDialogueBatches 的参考一致性切分。
 * 值为 @音频N 中的编号 N（本组件每批仅一条参考，恒为 1）。
 */
function buildRefIndexByName(
  characters: ParsedDialogueCharacter[],
  referenceAudios: Record<string, ReferenceAudio>,
): Map<string, number> {
  const refIndexByName = new Map<string, number>();
  let count = 0;
  for (const c of characters) {
    if (referenceAudios[c.name]) {
      if (count >= REFERENCE_AUDIO_MAX_COUNT) break;
      refIndexByName.set(c.name, 1);
      count++;
    }
  }
  return refIndexByName;
}

/**
 * 将对白按官方限制与「参考一致性」分批：
 * 1. 参考一致性：每批最多涉及一个参考音频角色（该批 references 只带这一条，
 *    台词行内以 @音频1 引用）——规避多参考时接口绑定错乱的问题；
 *    无参考角色的对白可并入任何批；不同参考角色交替处切批。
 * 2. 官方限制：每批台词 ≤250 字（预估 ≤120 秒音频），完整提示词 ≤3000 字符。
 * 按对白条目整句切分，不截断单句，批间保持剧情顺序。
 */
function buildDialogueBatches(
  dialogues: ParsedDialogueLine[],
  refIndexByName: Map<string, number>,
): Array<{ lines: ParsedDialogueLine[]; refName: string | null }> {
  const batches: Array<{ lines: ParsedDialogueLine[]; refName: string | null }> = [];
  let current: ParsedDialogueLine[] = [];
  let currentRef: string | null = null;
  let currentChars = 0;

  const pushBatch = () => {
    if (current.length > 0) batches.push({ lines: current, refName: currentRef });
    current = [];
    currentRef = null;
    currentChars = 0;
  };

  for (const d of dialogues) {
    const slot = refIndexByName.get(d.name);
    // 参考一致性：批已有参考且本条是不同参考 → 切批；批无参考且本条有参考 → 本批绑定该参考
    if (slot !== undefined && currentRef !== null && d.name !== currentRef) {
      pushBatch();
    } else if (slot !== undefined && currentRef === null) {
      currentRef = d.name;
    }
    // 字数超限切批（预估 250 字/批，防超 120 秒与 3000 字符）
    const lineLen = d.text.length + 40;
    if (current.length > 0 && currentChars + lineLen > BATCH_MAX_DIALOGUE_CHARS) {
      pushBatch();
      // 切批后本条若是参考角色，新批绑定其参考
      if (slot !== undefined) currentRef = d.name;
    }
    current.push(d);
    currentChars += lineLen;
  }
  pushBatch();
  return batches;
}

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

/**
 * 「剧本对白预览」按钮（含完整弹窗）：
 * 打开后自动解析剧本角色与全部对白；生成时组装官方剧本式提示词
 * （角色声音定义 + 逐句对白，参考音频角色用 @音频N 引用用户自上传音频）。
 * 超出官方单次限制（text_prompt ≤3000 字符、音频 ≤120 秒）时自动分批，
 * 每批均携带完整角色声音定义（音色跨批一致），生成后按顺序连续播放。
 */
export const ScriptDialoguePreviewButton: React.FC<ScriptDialoguePreviewButtonProps> = ({ disabled }) => {
  const { script, summary, textModel, textModels, creationMode } = useWorkflowStore();

  const [open, setOpen] = useState(false);
  const [characters, setCharacters] = useState<ParsedDialogueCharacter[]>([]);
  const [dialogues, setDialogues] = useState<ParsedDialogueLine[]>([]);
  // 角色名 → 参考音频（一个角色一个参考音频，每批生成中用 @音频N 引用其声音）
  const [referenceAudios, setReferenceAudios] = useState<Record<string, ReferenceAudio>>({});
  // 分段生成的对白音频（blob URL 数组，按剧本顺序连播；空=未生成）
  const [segmentUrls, setSegmentUrls] = useState<string[]>([]);
  const [isGenerating, setIsGenerating] = useState(false);
  // 生成进度（当前批次/总批次）
  const [genProgress, setGenProgress] = useState({ done: 0, total: 0 });
  const [isPlaying, setIsPlaying] = useState(false);
  // 当前播放的批次（从 1 起；0=未播放）
  const [playingSegment, setPlayingSegment] = useState(0);

  const generateSeqRef = useRef(0);
  const playSeqRef = useRef(0);
  const audioElRef = useRef<HTMLAudioElement | null>(null);
  const segmentUrlsRef = useRef<string[]>([]);
  const refAudioElRef = useRef<HTMLAudioElement | null>(null); // 参考音频试听（与对白连播独立）

  // ============ 参考音频 AI 生成（弹窗逻辑见 ReferenceAudioGenDialog） ============

  const [refGenOpen, setRefGenOpen] = useState(false);

  const handleOpenRefGen = () => {
    if (characters.length === 0) return;
    setRefGenOpen(true);
  };

  /** 全部应用：写入各角色参考音频（对白生成即使用其声音） */
  const handleApplyRefs = (refs: Record<string, ReferenceAudio>) => {
    setReferenceAudios(refs);
    setRefGenOpen(false);
    message.success(`已应用参考音频`);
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
    const isReplace = !!referenceAudios[name];
    if (!isReplace && Object.keys(referenceAudios).length >= REFERENCE_AUDIO_MAX_COUNT) {
      message.error(`参考音频最多支持 ${REFERENCE_AUDIO_MAX_COUNT} 个角色（单次生成的接口上限）`);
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
    if (!script.trim()) {
      message.warning('剧本内容为空，无法预览对白');
      return;
    }
    const { dialogues: dl, characters: pc } = parseScriptDialogues(script);
    // 注：剧本对白预览发生在分解前，角色尚无音色提示词（voicePrompt），
    // 声音描述只能由 parseScriptDialogues 从剧本人物关系简介中提取的性别/年龄推断
    setOpen(true);
    setDialogues(dl);
    setCharacters(pc);
    releaseAudio();
  };

  // ============ 分批生成 ============

  /**
   * 分批生成全部对白语音：超出官方单次限制（text_prompt ≤3000 字符、音频 ≤120 秒）时自动分批；
   * 每批最多携带一条参考音频（@音频1 引用，规避多参考时接口绑定错乱），批间保持剧情顺序，
   * 同一角色跨批声音一致（参考角色=同一参考音频，其余=同一声音描述）；批次串行请求，
   * 全部完成后按顺序连续播放。
   */
  const handleGenerate = async () => {
    if (dialogues.length === 0) return;

    const refIndexByName = buildRefIndexByName(characters, referenceAudios);
    const batches = buildDialogueBatches(dialogues, refIndexByName);

    stopPlay();
    const seq = ++generateSeqRef.current;
    releaseAudio();
    setIsGenerating(true);
    setGenProgress({ done: 0, total: batches.length });
    // 接入生成历史任务队列（与其他 AI 任务同一通道；多批次共用一个任务）
    const { addTask, completeTask, failTask } = useTaskQueueStore.getState();
    const taskId = addTask({
      type: 'dialogue-audio',
      name: `剧本对白语音（${dialogues.length} 条${batches.length > 1 ? `，分 ${batches.length} 批` : ''}）`,
      status: 'running',
      prompt: buildBatchPrompt(batches[0].lines, characters, refIndexByName).slice(0, 200),
      modelVariant: 'seed-audio-1.0',
    });

    const urls: string[] = [];
    let firstError: string | null = null;
    for (let i = 0; i < batches.length; i++) {
      if (seq !== generateSeqRef.current) return; // 已中止（关闭弹窗/重新生成）
      try {
        // 每批只带本批参考角色的那一条参考音频（编号恒为 @音频1）
        const batchRef = batches[i].refName ? referenceAudios[batches[i].refName!] : undefined;
        const res = await generateDialogueAudioApi({
          scriptPrompt: buildBatchPrompt(batches[i].lines, characters, refIndexByName),
          referenceAudios: batchRef ? [batchRef.base64] : [],
        });
        if (seq !== generateSeqRef.current) return;
        if (res.success && res.data?.audioBase64) {
          urls.push(base64ToBlobUrl(res.data.audioBase64));
          segmentUrlsRef.current = [...urls];
          setSegmentUrls([...urls]);
        } else {
          firstError = res.error || '未知错误';
          break; // 失败即中断后续批次，已生成的批次可播放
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
      message.success(
        batches.length > 1 ? `对白语音已分 ${batches.length} 批全部生成` : '对白语音已生成',
      );
      completeTask(taskId, { text: '对白语音已生成' });
      // 全部完成自动连续播放（被浏览器拦截时会提示手动播放）
      playFromSegment(0);
    } else if (urls.length > 0) {
      message.warning(`第 ${urls.length + 1} 批生成失败：${firstError}，前 ${urls.length} 批已生成可播放`, 6);
      failTask(taskId, firstError || '部分批次生成失败');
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

  return (
    <>
      <Button
        size="small"
        disabled={disabled}
        onClick={handleOpen}
        icon={<AudioLines size={12} />}
        className="text-text-muted hover:text-accent-primary"
      >
        剧本对白预览
      </Button>

      <Modal
        title="剧本对白预览"
        open={open}
        onCancel={handleClose}
        width={860}
        mask={{ closable: false }}
        keyboard={false}
        footer={
          <div className="flex items-center justify-between">
            <span className="text-xs text-text-muted">
              {dialogues.length > 0
                ? isGenerating
                  ? `正在生成对白语音（批次 ${Math.min(genProgress.done + 1, genProgress.total)}/${genProgress.total}）...`
                  : segmentUrls.length > 0
                    ? `已生成 ${segmentUrls.length} 段音频，可播放试听`
                    : `共 ${dialogues.length} 条对白${genProgress.total > 1 ? `，将分 ${genProgress.total} 批生成（超出单次上限自动分段）` : ''}`
                : ''}
            </span>
            <div className="flex items-center gap-2">
              <Button onClick={handleClose}>关闭</Button>
              <Button
                type="primary"
                onClick={handlePlayAll}
                loading={isGenerating}
                disabled={dialogues.length === 0}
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
          {/* 分段音频播放区：点击任意段从该段开始连续播放 */}
          {segmentUrls.length > 0 && (
            <div className="px-3 py-2.5 rounded-lg bg-bg-tertiary border border-border">
              <div className="text-xs text-text-muted mb-2">
                共 {segmentUrls.length} 段音频，点击任意段从该段开始连续播放
              </div>
              <div className="flex items-center gap-2 flex-wrap">
                {segmentUrls.map((_, i) => (
                  <button
                    key={i}
                    type="button"
                    disabled={isGenerating}
                    onClick={() => (playingSegment === i + 1 ? stopPlay() : playFromSegment(i))}
                    className={`
                      px-2.5 py-1 rounded-full border text-xs transition-colors inline-flex items-center gap-1
                      ${playingSegment === i + 1
                        ? 'bg-accent-primary/20 border-accent-primary text-accent-primary'
                        : 'border-border text-text-secondary hover:border-accent-primary/50 hover:text-accent-primary'}
                      ${isGenerating ? 'opacity-50 cursor-not-allowed' : ''}
                    `}
                  >
                    {playingSegment === i + 1 ? <Square size={12} /> : <Play size={12} />}
                    第 {i + 1} 段
                  </button>
                ))}
              </div>
            </div>
          )}

          {/* 角色简介区：可上传/AI 生成参考音频（对白生成最多携带 3 条），其余按简介描述声线 */}
          <div>
            <div className="flex items-center justify-between mb-2 max-md:flex-wrap max-md:gap-1">
              <span className="text-sm font-medium text-text-secondary">
                角色简介
                <span className="ml-2 text-xs text-text-muted">
                  一次性生成整段对白（标准普通话）；上传或 AI 生成参考音频的角色将使用参考声音（对白生成最多携带 {REFERENCE_AUDIO_MAX_COUNT} 条）
                </span>
              </span>
              <Button
                type="text"
                size="small"
                icon={<Wand2 size={13} />}
                onClick={handleOpenRefGen}
                disabled={characters.length === 0 || isGenerating}
                className="text-text-muted hover:text-accent-primary"
              >
                参考音频生成
              </Button>
            </div>
            {characters.length === 0 ? (
              <div className="px-3 py-6 text-center text-sm text-text-muted">
                {creationMode === 'mood'
                  ? '本片没有解析到对白——氛围影像默认无对白，属正常状态；若需只言片语，可在剧本节拍里写 角色名：「台词」'
                  : creationMode === 'story'
                    ? '未在剧本中解析到对白（电影叙事对白克制，若本集确无对白属正常；需要时在节拍里写 角色名：「台词」）'
                    : '未在剧本中解析到对白（对白格式：角色名：「台词内容」）'}
              </div>
            ) : (
              <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
                {characters.map((c) => {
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

          {/* 对白列表区（随整段提示词一次性生成） */}
          <div>
            <div className="text-sm font-medium text-text-secondary mb-2">
              对白列表
              <span className="ml-2 text-xs text-text-muted">
                共 {dialogues.length} 条，超出单次生成上限时自动分批（每批含全部角色声音定义，音色一致）
              </span>
            </div>
            <div className="max-h-[40vh] overflow-y-auto rounded-lg border border-border divide-y divide-border/50">
              {dialogues.length === 0 ? (
                <div className="px-3 py-6 text-center text-sm text-text-muted">
                  未在剧本中解析到对白
                </div>
              ) : (
                dialogues.map((d, i) => (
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
        characters={characters}
        dialogues={dialogues}
        textModel={textModel}
        textModels={textModels}
        summary={summary}
        appliedRefs={referenceAudios}
        onClose={() => setRefGenOpen(false)}
        onApply={handleApplyRefs}
      />
    </>
  );
}
