import { useState, useMemo, useEffect, useRef } from 'react';
import { Input, Button, Upload, Tag, Tooltip, Modal, Select, Switch } from 'antd';
import { Upload as UploadIcon, Sparkles, ArrowRight, FileText, Brain, Wrench, Flame, ChevronDown, Palette, Shuffle, XCircle, Search, Compass, RotateCcw, Clapperboard } from 'lucide-react';
import { motion, AnimatePresence } from 'framer-motion';
import { useWorkflowStore } from '../../stores/workflowStore';
import { useAgentTypes, type SubStyleItem, type ArtStyleItem, type HotScriptItem } from '@/modules/create/drama/workflow/hooks/useAgentTypes';
import { getArtStylePreview } from '@/modules/create/drama/workflow/utils/artStylePreviews';
import { CREATION_MODE_META, CREATION_MODE_ORDER, getCreationModeMeta } from '@/modules/create/drama/workflow/utils/creationModes';
import { useGenres, type GenreItem } from '@/modules/create/drama/workflow/hooks/useGenres';
import { useSkills } from '@/modules/create/drama/workflow/hooks/useSkills';
import { useDevelopmentDirections, type DevelopmentCategory, type DevelopmentDirection } from '@/modules/create/drama/workflow/hooks/useDevelopmentDirections';
import { DevelopmentDirectionModal } from '@/modules/create/drama/workflow/components/DevelopmentDirectionModal';
import { ModelPriceTag } from '@/shared/utils/modelPrice';
import { message } from '../../../../../../shared/utils/message';

const { TextArea } = Input;

/**
 * 剧本生成「深度思考」开关：开启且当前剧本模型为推理模型（reasoning）时，
 * 生成剧本走流式深度思考（loading 逐行展示铁律/梗概/背景/人物关系自检过程）。
 * 标准模式 Step1 与简化模式（第2集+）的模型选择区共用。
 */
export const ScriptDeepThinkingSwitch: React.FC = () => {
  const scriptDeepThinking = useWorkflowStore((s) => s.scriptDeepThinking);
  const setScriptDeepThinking = useWorkflowStore((s) => s.setScriptDeepThinking);
  const textModel = useWorkflowStore((s) => s.textModel);
  const textModels = useWorkflowStore((s) => s.textModels);
  const isGeneratingScript = useWorkflowStore((s) => s.isGeneratingScript);
  // 仅推理模型可用（配置源判定，非模型名推断）
  const modelSupports =
    (textModels || []).find((m) => m.id === textModel)?.reasoning === true;

  return (
    <Tooltip
      title={
        modelSupports
          ? '开启后生成剧本走深度思考流式：模型先按铁律/梗概/背景/人物关系逐项自检再输出终稿，思考过程逐行显示'
          : '当前剧本模型不支持深度思考，请切换为推理模型'
      }
      placement="top"
    >
      <span className="inline-flex items-center gap-1.5 text-xs text-text-muted select-none">
        深度思考
        <Switch
          size="small"
          checked={scriptDeepThinking && modelSupports}
          disabled={!modelSupports || isGeneratingScript}
          onChange={(checked) => setScriptDeepThinking(checked)}
        />
      </span>
    </Tooltip>
  );
};

/**
 * 片段生成「深度思考」开关：开启且当前剧本模型为推理模型（reasoning）时，
 * 生成片段走流式深度思考（loading 逐行展示节拍覆盖/提示词一致性等自检过程）。
 * 标准模式 step4 与简化模式片段生成面板（stepNumber=3）共用——
 * 生成与重新生成走同一 generateEpisodes 分流，开关开启即两者都生效。
 */
export const EpisodeDeepThinkingSwitch: React.FC = () => {
  const episodeDeepThinking = useWorkflowStore((s) => s.episodeDeepThinking);
  const setEpisodeDeepThinking = useWorkflowStore((s) => s.setEpisodeDeepThinking);
  const textModel = useWorkflowStore((s) => s.textModel);
  const textModels = useWorkflowStore((s) => s.textModels);
  const isGeneratingEpisodes = useWorkflowStore((s) => s.isGeneratingEpisodes);
  // 仅推理模型可用（配置源判定，非模型名推断）
  const modelSupports =
    (textModels || []).find((m) => m.id === textModel)?.reasoning === true;

  return (
    <Tooltip
      title={
        modelSupports
          ? '开启后生成片段走深度思考流式：模型先逐项自检（节拍覆盖/提示词一致性/资产引用/时长约束），思考过程逐行显示'
          : '当前剧本模型不支持深度思考，请先在步骤1切换为推理模型'
      }
      placement="top"
    >
      <span className="inline-flex items-center gap-1.5 text-xs text-text-muted select-none">
        深度思考
        <Switch
          size="small"
          checked={episodeDeepThinking && modelSupports}
          disabled={!modelSupports || isGeneratingEpisodes}
          onChange={(checked) => setEpisodeDeepThinking(checked)}
        />
      </span>
    </Tooltip>
  );
};

interface ScriptInputProps {
  onStepChange?: (step: number) => void;
}

export const ScriptInput: React.FC<ScriptInputProps> = ({ onStepChange }) => {
  const {
    topic,
    script,
    isGeneratingScript,
    agentType,
    artStyle: storeArtStyle,
    subStyle: storeSubStyle,
    skills,
    genre,
    creationMode,
    previousEpisodeScript,
    previousEpisodeSummary,
    isEnding,
    currentStep,
    textModel,
    textModels,
    setTopic,
    generateScript,
    setScript,
    setCurrentStep,
    setAgentType,
    setArtStyle,
    refreshArtStyleVideoPrompt,
    setSubStyle,
    setSkills,
    setGenre,
    setCreationMode,
    setIsEnding,
    setTextModel,

  } = useWorkflowStore();

  // 是否是从上一集延续的新分集（配置继承自上一集，不可修改）
  const isInherited = !!(previousEpisodeSummary || previousEpisodeScript);
  // 剧本生成完成后锁定输入（第1集剧本生成后不可修改配置）
  const isLocked = !!script;
  // 是否已经过了剧本分解步骤（currentStep >= 2 表示已解析/锁定）
  const isParsed = currentStep >= 2;

  const [subStyle, setSubStyleLocal] = useState<string>(''); // 子风格选择（本地展示态，持久值同步 workflowStore.setSubStyle）
  const [randomSeed, setRandomSeed] = useState<number>(0); // 用于随机热门剧本
  const [searchKeyword, setSearchKeyword] = useState(''); // 搜索关键字
  const [searchDropdownOpen, setSearchDropdownOpen] = useState(false); // 搜索下拉开关
  const searchRef = useRef<HTMLDivElement>(null);
  const { agentTypes, loading: loadingAgentTypes } = useAgentTypes();
  // 2026-11-29 三模式题材库隔离：题材按创作模式加载（story→电影题材库 / mood→氛围题材库 / drama→付费短剧）
  const { genres, loading: loadingGenres, loadedMode: genresLoadedMode } = useGenres(creationMode);
  const { skills: skillOptions, loading: loadingSkills } = useSkills();
  const { categories: directionCategories, isLoading: loadingDirections } = useDevelopmentDirections(creationMode);
  const [directionModalOpen, setDirectionModalOpen] = useState(false);

  // 获取当前选中的主风格
  const currentAgentType = useMemo(() => {
    return agentTypes.find((t) => t.id === agentType);
  }, [agentTypes, agentType]);

  // 获取当前主风格下的子风格列表
  const currentSubStyles = useMemo(() => {
    return currentAgentType?.subStyles || [];
  }, [currentAgentType]);

  // 获取当前主风格下的画风列表
  const currentArtStyles = useMemo(() => {
    return currentAgentType?.artStyles || [];
  }, [currentAgentType]);

  // 获取当前选中子风格的热门剧本（支持随机排序）
  const hotScripts = useMemo(() => {
    if (!subStyle || !currentAgentType?.subStyles) return [];
    const selectedSubStyle = currentAgentType.subStyles.find(s => s.id === subStyle);
    const scripts = selectedSubStyle?.hotScripts || [];
    if (scripts.length === 0) return [];
    // 随机打乱数组，每次 randomSeed 变化时重新计算
    const shuffled = [...scripts].sort(() => 0.5 - Math.random());
    return shuffled.slice(0, 5);
  }, [subStyle, currentAgentType, randomSeed]);

  // 所有风格下的全部热门剧本（用于搜索）
  const allHotScripts = useMemo(() => {
    const all: HotScriptItem[] = [];
    agentTypes.forEach((at) => {
      at.subStyles?.forEach((ss) => {
        ss.hotScripts?.forEach((s) => all.push(s));
      });
    });
    // 去重（按 content）
    const seen = new Set<string>();
    return all.filter((s) => {
      if (seen.has(s.content)) return false;
      seen.add(s.content);
      return true;
    });
  }, [agentTypes]);

  // 搜索过滤后的剧本列表
  const searchedScripts = useMemo(() => {
    if (!searchKeyword.trim()) return [];
    const kw = searchKeyword.toLowerCase();
    return allHotScripts
      .filter((s) => s.title.toLowerCase().includes(kw) || s.content.toLowerCase().includes(kw))
      .slice(0, 10);
  }, [searchKeyword, allHotScripts]);

  // 点击搜索外部关闭下拉
  useEffect(() => {
    const handler = (e: MouseEvent) => {
      if (searchRef.current && !searchRef.current.contains(e.target as Node)) {
        setSearchDropdownOpen(false);
      }
    };
    document.addEventListener('mousedown', handler);
    return () => document.removeEventListener('mousedown', handler);
  }, []);

  // 随机刷新热门剧本
  const handleRandomHotScripts = () => {
    setRandomSeed(prev => prev + 1);
  };

  // 类型列表加载完成后，默认选中第一个剧本类型
  // 2026-11-29 三模式题材库隔离：列表必须属于当前模式才能用来选默认值——
  // 切换模式后新库到达之前，旧库的列表不得被用来选第一项（否则会把上一模式的题材 id 带进新模式）
  const normalizedCreationMode = creationMode === 'story' || creationMode === 'mood' ? creationMode : 'drama';
  useEffect(() => {
    if (genresLoadedMode !== normalizedCreationMode) return;
    if (genres.length > 0 && !genre) {
      setGenre(genres[0].id);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [genres, genre, genresLoadedMode, normalizedCreationMode]);

  const handleGenreChange = (genreId: string) => {
    setGenre(genreId);
  };

  // 在组件加载和 agentTypes 加载完成后，设置默认子风格和画风
  useEffect(() => {
    if (agentTypes.length > 0) {
      const currentType = agentTypes.find((t) => t.id === agentType);

      // 子风格同步（store 为唯一真相源）：持久值有效时本地向 store 对齐——
      // 依赖 storeSubStyle 使项目数据晚于 agentTypes 到达时仍能纠正（防默认值先写 store 后被
      // 服务器值覆盖、本地展示与持久值漂移）；持久值为空时保持空（默认不选任何子风格，
      // 2026-11-27 需求：由用户主动点选，不再自动选第一个）
      if (currentType?.subStyles && currentType.subStyles.length > 0) {
        const persisted = storeSubStyle
          ? currentType.subStyles.find((s) => s.id === storeSubStyle)
          : undefined;
        if (persisted) {
          if (subStyle !== persisted.id) {
            setSubStyle(persisted.id, persisted.promptHint);
            setSubStyleLocal(persisted.id);
          }
        }
      }

      // 设置默认画风
      if (currentType?.artStyles && currentType.artStyles.length > 0 && !storeArtStyle) {
        const firstArtStyle = currentType.artStyles[0];
        setArtStyle(firstArtStyle.id, firstArtStyle.promptHint);
        // 拉取画风素材子分类系统提示词（头像/形象照多视图/场景/道具 4 组）
        void refreshArtStyleVideoPrompt();
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [agentTypes, agentType, storeArtStyle, storeSubStyle]);

  const handleAgentTypeChange = (type: string) => {
    setAgentType(type);
    // 找到新选中风格
    const newAgentType = agentTypes.find((t) => t.id === type);
    
    // 子风格默认不选（2026-11-27 需求）：切换电影风格后清空子风格，由用户主动点选；
    // 旧子风格 id 属于旧分类，切换后必须清空
    setSubStyle('', '');
    setSubStyleLocal('');
    
    // 设置默认画风（第一个）
    const artStyles = newAgentType?.artStyles || [];
    if (artStyles.length > 0) {
      setArtStyle(artStyles[0].id, artStyles[0].promptHint);
    } else {
      setArtStyle('', '');
    }
    // 画风变了 ⇒ 视频画风描述重拉（video.md 新画风默认值）；分解注入由后端按 id 直读
    void refreshArtStyleVideoPrompt();
  };

  const handleSubStyleChange = (subStyleId: string) => {
    // 本地展示态 + store 持久态（含 promptHint）双写，供 step3 片段分解/视频生成读取
    const selected = currentSubStyles.find((s) => s.id === subStyleId);
    setSubStyle(subStyleId, selected?.promptHint);
    setSubStyleLocal(subStyleId);
  };

  const handleArtStyleChange = (artStyleId: string) => {
    // 找到选中的画风对象，获取其 promptHint
    const selectedArtStyle = currentArtStyles.find((art) => art.id === artStyleId);
    setArtStyle(artStyleId, selectedArtStyle?.promptHint); // 保存到store
  };

  const handleSkillToggle = (skill: string) => {
    const newSkills = skills.includes(skill)
      ? skills.filter(s => s !== skill)
      : [...skills, skill];
    setSkills(newSkills);
  };

  const handleFileUpload = (file: File) => {
    const reader = new FileReader();
    reader.onload = (e) => {
      const content = e.target?.result as string;
      setScript(content);
      message.success('剧本上传成功');
      // 上传成功后自动进入第2步（剧本编辑）
      setCurrentStep(1);
      onStepChange?.(1);
    };
    reader.readAsText(file);
    return false;
  };

  const handleHotScriptClick = (content: string) => {
    // 已生成剧本:输入配置已锁定,禁止热门剧本覆盖话题(防止误触改掉已定稿内容)
    if (isLocked) {
      message.warning('剧本已生成,输入配置已锁定。如需更换剧本,请重新生成后再选择');
      return;
    }
    // 未生成但已有话题:二次确认覆盖,避免误触丢失已输入内容
    if (topic.trim()) {
      Modal.confirm({
        title: '确认用热门剧本覆盖当前话题？',
        content: '话题输入框已有内容，确认后将被热门剧本内容替换（当前输入不会被保存）',
        okText: '确认覆盖',
        okButtonProps: { danger: true },
        cancelText: '取消',
        onOk: () => {
          setTopic(content);
          message.info('热门剧本已填充到输入框');
        },
      });
      return;
    }
    setTopic(content);
    message.info('热门剧本已填充到输入框');
  };

  const handleDirectionClick = (category: DevelopmentCategory, direction: DevelopmentDirection) => {
    // 已生成剧本:配置锁定,禁止覆盖
    if (isLocked) {
      message.warning('剧本已生成,输入配置已锁定。如需更换剧本,请重新生成后再选择');
      setDirectionModalOpen(false);
      return;
    }
    if (topic.trim()) {
      Modal.confirm({
        title: '覆盖当前输入内容?',
        content: '输入话题或故事梗概已有内容,选择发展方向将替换它(当前内容不会被保存)',
        okText: '替换',
        cancelText: '取消',
        onOk: () => {
          setTopic(direction.name);
          setIsEnding(direction.isEnding);
          message.info(direction.isEnding ? '已选择大结局方向' : '已选择分集发展方向');
          setDirectionModalOpen(false);
        },
      });
      return;
    }
    setTopic(direction.name);
    setIsEnding(direction.isEnding);
    message.info(direction.isEnding ? '已选择大结局方向' : '已选择分集发展方向');
    setDirectionModalOpen(false);
  };

  const handleGenerate = async () => {
    if (!topic.trim()) {
      message.warning('请输入话题或故事梗概');
      return;
    }
    // 剧本类型是必选的，默认已选择第一个，但如果没有选则报错
    if (!genre) {
      message.warning('请选择剧本类型');
      return;
    }
    // 画风是必选的，默认已选择第一个，但如果没有选则报错
    if (!storeArtStyle) {
      message.warning('请选择画风');
      return;
    }
    const success = await generateScript(subStyle || undefined, storeArtStyle);
    if (success) {
      setCurrentStep(1);
      onStepChange?.(1);
    }
  };

  const handleRegenerateStory = async () => {
    if (!topic.trim()) {
      message.warning('请输入话题或故事梗概');
      return;
    }
    if (!genre) {
      message.warning('请选择剧本类型');
      return;
    }
    if (!storeArtStyle) {
      message.warning('请选择画风');
      return;
    }
    const success = await generateScript(subStyle || undefined, storeArtStyle, true);
    if (success) {
      setCurrentStep(1);
      onStepChange?.(1);
    }
  };

  return (
    <div className="space-y-6 relative">
      {/* 输入区域 */}
      <div className="space-y-6">
        {/* 继承提示 */}
        {isInherited && (
          <div className="flex items-center gap-2 px-4 py-3 rounded-lg bg-blue-500/10 border border-blue-500/20 text-blue-500 text-sm">
            <FileText size={16} />
            <span>本集配置继承自上一集，不可修改。点击「生成剧本」即可基于上一集剧情创作下一集。</span>
          </div>
        )}

        {/* 剧本生成后锁定提示 */}
        {isLocked && !isInherited && (
          <div className="flex items-center gap-2 px-4 py-3 rounded-lg bg-amber-500/10 border border-amber-500/20 text-amber-500 text-sm">
            <FileText size={16} />
            <span>剧本已生成，步骤1配置已锁定。如需修改请重新生成剧本（将清空后续步骤数据）。</span>
          </div>
        )}

        {/* 风格配置：仅在第1集显示，第2集+隐藏（项目级资产） */}
        {!isInherited && (
          <>
            {/* 创作模式选择（项目级）：三种模式的系统提示词完全隔离（2026-11-29）——
                付费短剧 / 电影叙事 / 氛围影像，各自决定从剧本到分镜的全链口径；
                名称与描述统一取自 utils/creationModes.ts，不在这里各写一份 */}
            <div>
              <label className="flex items-center text-sm font-medium text-text-secondary mb-3">
                <Clapperboard size={16} className="mr-2 text-accent-primary" />
                选择创作模式
                <span className="ml-2 text-xs text-text-muted">决定从剧本到分镜的全链创作口径（项目级，全部分集统一）</span>
              </label>
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                {CREATION_MODE_ORDER.map((modeId) => {
                  const mode = CREATION_MODE_META[modeId];
                  const isSelected = (creationMode || 'drama') === modeId;
                  return (
                    <Tooltip key={modeId} title={mode.desc} placement="top">
                      <button
                        type="button"
                        disabled={isLocked}
                        onClick={() => {
                          setCreationMode(modeId);
                          // 三模式题材库隔离：旧题材不属于新模式的题材库 ⇒ 清空，
                          // 由「默认选中第一个剧本类型」的 effect 在新库到达后回落到第一项。
                          // 只在用户主动切换时清空——存量项目的题材不做自动改写。
                          setGenre('');
                        }}
                        className={`
                          px-3 py-2 rounded-lg border text-sm font-medium transition-all duration-200 text-left
                          flex items-start gap-2
                          ${isSelected
                            ? 'bg-accent-primary/20 border-accent-primary text-accent-primary'
                            : 'bg-bg-tertiary border-border text-text-muted hover:border-border-active'
                          }
                          ${isLocked ? 'opacity-50 cursor-not-allowed' : ''}
                        `}
                      >
                        <span>{mode.icon}</span>
                        <span>
                          <span className="block">{mode.name}</span>
                          <span className="block text-xs font-normal opacity-70 mt-0.5 line-clamp-2">{mode.desc}</span>
                        </span>
                      </button>
                    </Tooltip>
                  );
                })}
              </div>
            </div>

            {/* 剧本类型选择 */}
            <div>
              <label className="flex items-center text-sm font-medium text-text-secondary mb-3">
                <Clapperboard size={16} className="mr-2 text-accent-primary" />
                选择剧本类型
                {loadingGenres && <span className="ml-2 text-xs text-text-muted">加载中...</span>}
                <span className="ml-2 text-xs text-text-muted">不同类型使用不同的专属创作提示词</span>
              </label>
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                {genres.map((g: GenreItem) => (
                  <Tooltip key={g.id} title={g.description} placement="top">
                    <button
                      type="button"
                      disabled={isLocked}
                      onClick={() => handleGenreChange(g.id)}
                      className={`
                        px-3 py-2 rounded-lg border text-sm font-medium transition-all duration-200
                        flex items-center gap-2
                        ${genre === g.id
                          ? 'bg-accent-primary/20 border-accent-primary text-accent-primary'
                          : 'bg-bg-tertiary border-border text-text-secondary hover:border-border-active'
                        }
                        ${isLocked ? 'opacity-50 cursor-not-allowed' : ''}
                      `}
                    >
                      <span>{g.icon}</span>
                      <span>{g.name}</span>
                    </button>
                  </Tooltip>
                ))}
              </div>
            </div>

            {/* 智能体类型选择 */}
            <div>
              <label className="flex items-center text-sm font-medium text-text-secondary mb-3">
                <Brain size={16} className="mr-2 text-accent-primary" />
                选择电影风格
                {loadingAgentTypes && <span className="ml-2 text-xs text-text-muted">加载中...</span>}
              </label>
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                {agentTypes.map((type: { id: string; name: string; icon: string; description: string }) => (
                  <Tooltip key={type.id} title={type.description} placement="top">
                    <button
                      type="button"
                      disabled={isLocked}
                      onClick={() => handleAgentTypeChange(type.id)}
                      className={`
                        px-3 py-2 rounded-lg border text-sm font-medium transition-all duration-200
                        flex items-center gap-2
                        ${agentType === type.id
                          ? 'bg-accent-primary/20 border-accent-primary text-accent-primary'
                          : 'bg-bg-tertiary border-border text-text-secondary hover:border-border-active'
                        }
                        ${isLocked ? 'opacity-50 cursor-not-allowed' : ''}
                      `}
                    >
                      <span>{type.icon}</span>
                      <span>{type.name}</span>
                    </button>
                  </Tooltip>
                ))}
              </div>
            </div>

            {/* 子风格选择 - 联动显示 */}
            <AnimatePresence>
              {currentSubStyles.length > 0 && (
                <motion.div
                  initial={{ opacity: 0, height: 0 }}
                  animate={{ opacity: 1, height: 'auto' }}
                  exit={{ opacity: 0, height: 0 }}
                  transition={{ duration: 0.2 }}
                >
                  <label className="flex items-center text-sm font-medium text-text-secondary mb-3">
                    <ChevronDown size={16} className="mr-2 text-accent-primary" />
                    选择子风格（可选）
                    <span className="ml-2 text-xs text-text-muted">更精细的风格定位</span>
                  </label>
                  <div className="flex flex-wrap gap-2">
                    {currentSubStyles.map((sub: SubStyleItem) => (
                      <Tooltip key={sub.id} title={sub.description} placement="top">
                        <button
                          type="button"
                          disabled={isLocked}
                          onClick={() => handleSubStyleChange(sub.id)}
                          className={`
                            px-3 py-1.5 rounded-full border text-sm transition-all duration-200
                            ${subStyle === sub.id
                              ? 'bg-accent-primary/20 border-accent-primary text-accent-primary'
                              : 'bg-bg-tertiary border-border text-text-secondary hover:border-border-active'
                            }
                            ${isLocked ? 'opacity-50 cursor-not-allowed' : ''}
                          `}
                        >
                          {sub.name}
                        </button>
                      </Tooltip>
                    ))}
                  </div>
                </motion.div>
              )}
            </AnimatePresence>

            {/* 画风选择 - 联动显示 */}
            <AnimatePresence>
              {currentArtStyles.length > 0 && (
                <motion.div
                  initial={{ opacity: 0, height: 0 }}
                  animate={{ opacity: 1, height: 'auto' }}
                  exit={{ opacity: 0, height: 0 }}
                  transition={{ duration: 0.2 }}
                >
                  <label className="flex items-center text-sm font-medium text-text-secondary mb-3">
                    <Palette size={16} className="mr-2 text-accent-primary" />
                    选择画风
                    <span className="ml-2 text-xs text-text-muted">默认为第一个画风</span>
                  </label>
                  <div className="flex flex-wrap gap-2">
                    {currentArtStyles.map((art: ArtStyleItem) => {
                      // 画风预览图：未配置的按钮保持纯文字，不影响现有功能
                      const artPreview = getArtStylePreview(art.id);
                      return (
                        <Tooltip
                          key={art.id}
                          placement="top"
                          title={
                            artPreview ? (
                              <div className="flex flex-col items-center gap-1.5">
                                <img
                                  src={artPreview}
                                  alt={art.name}
                                  className="w-72 max-w-none rounded-lg block"
                                />
                                <div className="text-xs opacity-80 max-w-72 whitespace-normal">
                                  {art.promptHint}
                                </div>
                              </div>
                            ) : (
                              art.promptHint
                            )
                          }
                        >
                          <button
                            type="button"
                            disabled={isLocked}
                            onClick={() => handleArtStyleChange(art.id)}
                            className={`
                              inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full border text-sm transition-all duration-200
                              ${storeArtStyle === art.id
                                ? 'bg-accent-primary/20 border-accent-primary text-accent-primary'
                                : 'bg-bg-tertiary border-border text-text-secondary hover:border-border-active'
                              }
                              ${isLocked ? 'opacity-50 cursor-not-allowed' : ''}
                            `}
                          >
                            {artPreview && (
                              <img
                                src={artPreview}
                                alt=""
                                aria-hidden
                                className="w-5 h-5 rounded-full object-cover shrink-0"
                              />
                            )}
                            {art.name}
                          </button>
                        </Tooltip>
                      );
                    })}
                  </div>
                </motion.div>
              )}
            </AnimatePresence>
          </>
        )}

        {/* 输入话题或故事梗概 */}
        <div>
          <div className="flex items-center justify-between mb-2 max-md:flex-wrap max-md:gap-2">
            <label className="block text-sm font-medium text-text-secondary">
              {isInherited ? '主题或故事方向（基于上一集剧情续写）' : '输入话题或故事梗概'}
            </label>
            <div className="flex items-center gap-1">
              {/* 上传剧本：紧跟话题输入框，替代原底部按钮区位置 */}
              {!isInherited && (
                <Upload
                  accept=".txt,.doc,.docx,.md"
                  beforeUpload={isLocked ? () => false : handleFileUpload}
                  showUploadList={false}
                  disabled={isLocked}
                >
                  <Button
                    type="text"
                    size="small"
                    disabled={isLocked}
                    icon={<UploadIcon size={14} />}
                    className="text-text-muted hover:text-accent-primary"
                  >
                    上传剧本
                  </Button>
                </Upload>
              )}
              <Button
                type="text"
                size="small"
                icon={<Compass size={14} />}
                loading={loadingDirections}
                onClick={() => {
                  setDirectionModalOpen(true);
                }}
                disabled={isLocked}
                className="text-text-muted hover:text-accent-primary"
              >
                发展方向
              </Button>
            </div>
          </div>
          <TextArea
            value={topic}
            onChange={(e) => !isLocked && setTopic(e.target.value)}
            placeholder={isInherited ? getCreationModeMeta(creationMode).inheritedPlaceholder : getCreationModeMeta(creationMode).placeholder}
            autoSize={{ minRows: 4, maxRows: 8 }}
            readOnly={isLocked}
            className={`bg-bg-tertiary border-border rounded-lg ${isLocked ? 'opacity-60 cursor-not-allowed' : ''}`}
          />
          {isEnding && (
            <div className="mt-2 text-xs text-amber-500 flex items-center gap-1">
              <Flame size={12} />
              <span>已标记为「大结局」，生成剧本时将作为最终集收尾</span>
            </div>
          )}
        </div>

        {/* 热门剧本推荐(剧本生成后配置锁定,隐藏避免误触覆盖话题)：
            标题后同一行展示 5 个预制剧本标题标签，悬停查看简介，避免大卡片误点击 */}
        {hotScripts.length > 0 && !isInherited && !isLocked && (
          <div>
            <div className="flex items-center flex-wrap gap-2">
              <label className="flex items-center text-sm font-medium text-text-secondary whitespace-nowrap">
                <Flame size={16} className="mr-1 text-orange-500" />
                热门剧本推荐
                <span className="ml-1 text-xs text-text-muted">点击使用，悬停查看简介</span>
              </label>
              {hotScripts.slice(0, 5).map((script: HotScriptItem, index: number) => (
                <Tooltip
                  key={index}
                  placement="top"
                  title={
                    <div className="max-w-xs whitespace-pre-wrap text-xs leading-relaxed">
                      {script.content}
                    </div>
                  }
                >
                  <button
                    type="button"
                    onClick={() => handleHotScriptClick(script.content)}
                    className="px-2.5 py-1 rounded-full border border-border bg-bg-tertiary text-xs text-text-secondary hover:border-accent-primary/50 hover:text-accent-primary transition-colors max-w-[160px] truncate"
                  >
                    {script.title}
                  </button>
                </Tooltip>
              ))}
              <div className="flex items-center gap-2 ml-auto max-md:ml-0">
                {/* 搜索框 */}
                <div ref={searchRef} className="relative">
                  <div className="flex items-center gap-1 px-2 py-0.5 rounded-lg bg-bg-tertiary border border-border hover:border-accent-primary/50 transition-colors">
                    <Search size={14} className="text-text-muted flex-shrink-0" />
                    <input
                      type="text"
                      value={searchKeyword}
                      onChange={(e) => {
                        setSearchKeyword(e.target.value);
                        setSearchDropdownOpen(true);
                      }}
                      onFocus={() => setSearchDropdownOpen(true)}
                      placeholder="搜索预制剧本..."
                      className="bg-transparent border-none outline-none text-xs text-text-primary placeholder:text-text-muted w-32"
                    />
                    {searchKeyword && (
                      <button
                        onClick={() => { setSearchKeyword(''); setSearchDropdownOpen(false); }}
                        className="flex-shrink-0"
                      >
                        <XCircle size={12} className="text-text-muted hover:text-text-primary" />
                      </button>
                    )}
                  </div>
                  {/* 搜索下拉结果 */}
                  {searchDropdownOpen && searchedScripts.length > 0 && (
                    <div className="absolute right-0 top-full mt-1 w-80 bg-bg-secondary border border-border rounded-lg shadow-xl z-50 max-h-64 overflow-y-auto">
                      {searchedScripts.map((script, idx) => (
                        <button
                          key={idx}
                          type="button"
                          onClick={() => {
                            handleHotScriptClick(script.content);
                            setSearchKeyword('');
                            setSearchDropdownOpen(false);
                          }}
                          className="w-full text-left px-3 py-2.5 hover:bg-bg-tertiary transition-colors border-b border-border/50 last:border-b-0"
                        >
                          <div className="flex items-center justify-between">
                            <span className="text-sm font-medium text-text-primary truncate">{script.title}</span>
                            <span className="text-xs text-text-muted flex-shrink-0 ml-2">{script.clicks} 次</span>
                          </div>
                          <p className="text-xs text-text-muted mt-0.5 line-clamp-1">{script.content}</p>
                        </button>
                      ))}
                    </div>
                  )}
                  {/* 搜索无结果 */}
                  {searchDropdownOpen && searchKeyword.trim() && searchedScripts.length === 0 && (
                    <div className="absolute right-0 top-full mt-1 w-80 bg-bg-secondary border border-border rounded-lg shadow-xl z-50">
                      <div className="px-3 py-4 text-center text-sm text-text-muted">
                        未找到匹配的剧本
                      </div>
                    </div>
                  )}
                </div>
                <Button
                  type="text"
                  size="small"
                  onClick={handleRandomHotScripts}
                  icon={<Shuffle size={14} />}
                  className="text-text-muted hover:text-accent-primary"
                >
                  随机
                </Button>
              </div>
            </div>
          </div>
        )}

        {/* 技能选择：仅在第1集显示 */}
        {!isInherited && (
          <div>
            <label className="flex items-center text-sm font-medium text-text-secondary mb-3">
              <Wrench size={16} className="mr-2 text-accent-secondary" />
              选择 AI 技能（可多选）
              <Tag className="ml-2 text-xs" color="blue">{skills.length} 项已选</Tag>
              {loadingSkills && <span className="ml-2 text-xs text-text-muted">加载中...</span>}
            </label>
            <div className="flex flex-wrap gap-2">
              {skillOptions.map((skill: { id: string; name: string; icon: string; description: string }) => {
                const isSelected = skills.includes(skill.id);
                return (
                  <Tooltip key={skill.id} title={skill.description} placement="top">
                    <button
                      type="button"
                      disabled={isLocked}
                      onClick={() => handleSkillToggle(skill.id)}
                      className={`
                        px-3 py-1.5 rounded-full border text-sm transition-all duration-200
                        flex items-center gap-1.5
                        ${isSelected
                          ? 'bg-accent-secondary/20 border-accent-secondary text-accent-secondary'
                          : 'bg-bg-tertiary border-border text-text-muted hover:border-border-active'
                        }
                        ${isLocked ? 'opacity-50 cursor-not-allowed' : ''}
                      `}
                    >
                      <span>{skill.icon}</span>
                      <span>{skill.name}</span>
                    </button>
                  </Tooltip>
                );
              })}
            </div>
          </div>
        )}
      </div>

      {/* 底部按钮区域 */}
      <div className="flex items-center justify-end gap-3 pt-4 border-t border-border max-md:flex-wrap">
        {/* 剧本模型选择（生成剧本按钮前，随按钮组右对齐，选择后 Step1 生成与 Step2 重新生成共用此模型） */}
        <div className="flex items-center gap-2">
          <span className="text-xs text-text-muted whitespace-nowrap">剧本模型:</span>
          <Select
            value={textModel}
            onChange={setTextModel}
            disabled={isGeneratingScript}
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
          <ModelPriceTag model={(textModels || []).find(m => m.id === textModel)} />
          {/* 剧本深度思考开关：开启且模型为推理模型时走流式深度思考（思考过程逐行显示） */}
          <ScriptDeepThinkingSwitch />
        </div>

        {/* 主操作按钮：生成剧本 / 下一步 */}
        {!isInherited && script && !isParsed && (
          <Button
            size="large"
            onClick={handleRegenerateStory}
            loading={isGeneratingScript}
            disabled={isGeneratingScript}
            icon={<RotateCcw size={18} />}
            className="border-border hover:border-accent-primary"
          >
            {isGeneratingScript ? '正在生成...' : '重新生成故事'}
          </Button>
        )}
        {!isInherited && (
          <Button
            type="primary"
            size="large"
            onClick={script ? () => { setCurrentStep(1); onStepChange?.(1); } : handleGenerate}
            loading={isGeneratingScript}
            disabled={isGeneratingScript}
            icon={script ? <ArrowRight size={18} /> : <Sparkles size={18} />}
            iconPlacement={script ? 'end' : 'start'}
            className="bg-gradient-to-r from-accent-primary to-accent-secondary border-0"
          >
            {isGeneratingScript ? '正在生成剧本...' : script ? '下一步' : '生成剧本'}
          </Button>
        )}

        {/* 第2集+ 的生成剧本按钮（继承模式） */}
        {isInherited && !script && (
          <Button
            type="primary"
            size="large"
            onClick={handleGenerate}
            loading={isGeneratingScript}
            disabled={isGeneratingScript}
            icon={<Sparkles size={18} />}
            className="bg-gradient-to-r from-accent-primary to-accent-secondary border-0"
          >
            {isGeneratingScript ? '正在生成剧本...' : '生成剧本'}
          </Button>
        )}
      </div>
      <DevelopmentDirectionModal
        open={directionModalOpen}
        onClose={() => setDirectionModalOpen(false)}
        categories={directionCategories}
        loading={loadingDirections}
        onSelect={handleDirectionClick}
      />
    </div>
  );
};