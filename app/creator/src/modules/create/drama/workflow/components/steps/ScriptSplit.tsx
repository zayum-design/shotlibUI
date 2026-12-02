import { useState, useMemo, useEffect } from 'react';
import { Button, Spin, Empty, Tabs, Select, Modal, Checkbox, Radio, Tooltip, message } from 'antd';
import { Users, MapPin, Globe, ArrowRight, Layers, Network, User, Contact, Image, Package } from 'lucide-react';
import { motion } from 'framer-motion';
import { useWorkflowStore } from '../../stores/workflowStore';
import { CharacterCard } from '@/shared/components/ui/CharacterCard';
import { CharacterAssetPreview } from '@/shared/components/ui/CharacterAssetPreview';
import { SceneCard } from '@/shared/components/ui/SceneCard';
import { PropCard } from '@/shared/components/ui/PropCard';
import { EraDisplay } from '@/shared/components/ui/EraDisplay';
import { RelationshipNetworkDisplay } from '@/shared/components/ui/RelationshipNetworkDisplay';
import { ImagePreview } from '@/shared/components/ui/ImagePreview';
import { ModelPriceTag } from '@/shared/utils/modelPrice';
import { filterImageModelsByMode } from '@/shared/utils/imageModelCapability';
import { EpisodeDeepThinkingSwitch } from './ScriptInput';
import { useResolvedImageUrls } from '../../hooks/useWorkflowImageResolver';
import { filterEpisodeProps } from '../../utils/workflowUtils';
import { isPortraitOfEpisode } from '../../utils/portraitSlots';
import { PROP_NUM_IMAGES } from '../../api/propApi';

interface ScriptSplitProps {
  onStepChange?: (step: number) => void;
}

export const ScriptSplit: React.FC<ScriptSplitProps> = ({
  onStepChange,
}) => {
  const {
    script,
    characters,
    scenes,
    props,
    era,
    relationshipNetwork,
    episodes,
    isParsingScript,
    setCurrentStep,
    generateEpisodes,
    batchGenerateAvatars,
    batchGeneratePortraits,
    batchGenerateScenes,
    batchGenerateProps,
    activeCharacterIds,
    activeSceneIds,
    activePropIds,
    imageModels,
    imageModel,
    currentProjectId,
    currentEpisodeNumber,
    videoModel,
    videoModels,
    episodeMaxDuration,
    setEpisodeMaxDuration,
    textModel,
    textModels,
    setTextModel,
    isGeneratingEpisodes,
    imageResolutionTier,
  setImageResolutionTier,
} = useWorkflowStore();

  const [activeTab, setActiveTab] = useState('characters');
  const [batchModel, setBatchModel] = useState(imageModel);

  // 批量模型下拉框按当前标签页的批量用途收窄候选：
  //   - 场景页 / 道具页：批量任务只有一种用途（纯文生图）→ 只列文生图模型
  //   - 角色页：批量头像(文生图)与批量形象照(图生图编辑)共用这一个下拉框，
  //     两种能力都要，单一模型无法同时满足 → 列出全部模型，
  //     由 store 在实际生成时按用途各自解析（resolvePurposeImageModel）
  const batchModelOptions = useMemo(() => {
    if (activeTab === 'scenes' || activeTab === 'props') {
      return filterImageModelsByMode(imageModels, 'text2image');
    }
    return imageModels;
  }, [activeTab, imageModels]);

  // 模型列表异步加载完成后同步批量模型：
  // 优先级 之前选中的（batchModel 仍在列表中则保留）→ 推荐模型 → 当前 imageModel → 列表第一个
  useEffect(() => {
    if (!imageModels.length) return;
    if (imageModels.some((m) => m.id === batchModel && !m.disabled)) return;
    const recommended = imageModels.find((m) => m.recommended && !m.disabled);
    const fallback = imageModels.find((m) => m.id === imageModel && !m.disabled) || imageModels.find((m) => !m.disabled);
    setBatchModel(recommended?.id || fallback?.id || imageModel);
  }, [imageModels]); // eslint-disable-line react-hooks/exhaustive-deps

  // 候选列表随标签页变化后，当前选中值可能已不在候选内 → 重新解析到合法值
  useEffect(() => {
    if (!batchModelOptions.length) return;
    if (batchModelOptions.some((m) => m.id === batchModel && !m.disabled)) return;
    const preferred = batchModelOptions.find((m) => m.id === imageModel && !m.disabled)
      || batchModelOptions.find((m) => m.recommended && !m.disabled)
      || batchModelOptions.find((m) => !m.disabled);
    if (preferred) setBatchModel(preferred.id);
  }, [batchModelOptions, batchModel, imageModel]);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [confirmLoading, setConfirmLoading] = useState(false);

  // 图片预览状态
  const [previewOpen, setPreviewOpen] = useState(false);
  const [previewImages, setPreviewImages] = useState<string[]>([]);
  const [previewIndex, setPreviewIndex] = useState(0);
  const [previewTitle, setPreviewTitle] = useState('');

  // 场景批量生成不再弹视角选择：固定只生成正面（正面是代表图与其他视角图的生成参考）
  const [isBatchGeneratingScenes, setIsBatchGeneratingScenes] = useState(false);

  // 按当前分集活跃ID过滤（旧数据无活跃ID时回退按本集剧本名称匹配，≥2字，
  // 避免多集项目下其他分集新增的资产串进本分集列表）
  const matchNameInScript = (name?: string) => {
    const n = (name || '').trim();
    return n.length >= 2 && !!script?.includes(n);
  };
  const displayedCharacters = activeCharacterIds?.length
    ? characters.filter(c => activeCharacterIds.includes(c.id))
    : characters.filter(c => matchNameInScript(c.name));
  const displayedScenes = activeSceneIds?.length
    ? scenes.filter(s => activeSceneIds.includes(s.id))
    : scenes.filter(s => matchNameInScript(s.name));

  // 道具为项目级资产，按当前分集活跃ID过滤（与角色/场景同机制；旧数据回退按剧本匹配）
  const displayedProps = filterEpisodeProps(props, activePropIds, script);

  // 批量生成道具图确认弹窗（流程与场景批量生成对齐：弹窗确认 → store 批量任务）
  // propForceRegenerate：全部道具已有图时，确认后走 force 全部重新生成（覆盖现有图）
  const [propConfirmModalOpen, setPropConfirmModalOpen] = useState(false);
  const [propForceRegenerate, setPropForceRegenerate] = useState(false);
  const [isBatchGeneratingProps, setIsBatchGeneratingProps] = useState(false);
  const pendingPropCount = displayedProps.filter((p) => !p.imageUrls?.length && !p.isGenerating).length;
  const allPropsHaveImages = displayedProps.length > 0 && displayedProps.every((p) => p.imageUrls?.length);
  const openPropConfirm = () => {
    setPropForceRegenerate(allPropsHaveImages);
    setPropConfirmModalOpen(true);
  };

  // 批量解析场景图片资产
  const sceneAssetIds = useMemo(
    () => displayedScenes.flatMap((s) => s.imageAssetIds || []).filter(Boolean) as string[],
    [displayedScenes],
  );
  const { getUrl } = useResolvedImageUrls(sceneAssetIds);
  const getSceneImageUrl = (scene: typeof displayedScenes[number], index: number) =>
    getUrl(scene.imageAssetIds?.[index]) || scene.imageUrls?.[index] || '';

  // 批量解析道具图片资产（与场景同一解析 hook，资产 ID 互不重叠）
  const propAssetIds = useMemo(
    () => displayedProps.flatMap((p) => p.imageAssetIds || []).filter(Boolean) as string[],
    [displayedProps],
  );
  const { getUrl: getPropUrl } = useResolvedImageUrls(propAssetIds);
  const getPropImageUrl = (prop: typeof displayedProps[number], index: number) =>
    getPropUrl(prop.imageAssetIds?.[index]) || prop.imageUrls?.[index] || '';

  const displayedRelationships = activeCharacterIds?.length && relationshipNetwork
    ? {
        ...relationshipNetwork,
        relationships: relationshipNetwork.relationships.filter(
          rel => activeCharacterIds.includes(rel.fromCharacterId) && activeCharacterIds.includes(rel.toCharacterId)
        ),
      }
    : relationshipNetwork;

  // 第4步完成后锁定（片段已生成，不可重新分解）。
  // 锁定只针对「重新分解剧本」（会清空片段）；批量生成头像/形象照/场景图/道具图不受此锁影响——
  // 它们只覆盖资产行的图片，片段数据不动，分镜参考图由 renderVisualPrompt 按角色/场景 ID 实时解析
  const isLocked = episodes.length > 0;

  // 片段已生成时批量生成的说明文案（确认弹窗附带）
  const batchWithEpisodesHint = '已生成的片段不受影响，分镜中的参考图会实时更新为新图。';
  // 形象照按当前集判定（与 store 的 clearDerivedImages / batchGeneratePortraits 同口径：
  // 未标记分集的旧数据对所有集可见，视作当前集）
  const episodeNumber = currentEpisodeNumber ?? 1;

  // 批量生成头像：全部已有头像时，弹出与单个「重新生成头像」一致的二次确认
  const handleBatchGenerateAvatars = () => {
    const allHaveAvatars = displayedCharacters.length > 0 && displayedCharacters.every(c => c.avatarImages?.length);
    if (!allHaveAvatars) {
      batchGenerateAvatars(batchModel);
      return;
    }
    (window as any).__avatarClearChecked = false;
    Modal.confirm({
      title: '更换头像',
      content: (
        <div className="space-y-2">
          <p className="text-sm text-text-secondary">头像生成后会导致多视图和形象照与新头像不匹配，请选择处理方式：</p>
          <Checkbox
            className="avatar-clear-checkbox"
            onChange={(e) => {
              (window as any).__avatarClearChecked = e.target.checked;
            }}
          >
            清空多视图和当前集形象照
          </Checkbox>
          {isLocked && (
            <p className="text-xs text-text-muted">
              {batchWithEpisodesHint}勾选后，分镜引用的多视图/当前集形象照会暂时无图，需重新生成形象照恢复；其他分集的形象照保留不动。
            </p>
          )}
        </div>
      ),
      okText: '确定',
      cancelText: '取消',
      onOk() {
        const shouldClear = !!(window as any).__avatarClearChecked;
        batchGenerateAvatars(batchModel, { force: true, clearDerived: shouldClear });
      },
    });
  };

  // 批量生成形象照：已有多视图/当前集形象照时，二次确认后清空并重新生成
  // （只看当前集槽位：清空与重新生成都只作用于当前集，他集形象照不在本次范围内）
  const handleBatchGeneratePortraits = () => {
    const hasDerived = displayedCharacters.some(
      c => c.multiViewImages?.some(img => img.imageUrl)
        || c.fullBodyImages?.some(img => img.imageUrl && isPortraitOfEpisode(img, episodeNumber)),
    );
    if (!hasDerived) {
      batchGeneratePortraits(batchModel);
      return;
    }
    Modal.confirm({
      title: '重新生成形象照',
      content: isLocked
        ? `将清空现有的多视图和当前集形象照并重新生成（其他分集的形象照不受影响）。${batchWithEpisodesHint}重新生成完成前，分镜引用的多视图/当前集形象照暂无图。是否继续？`
        : '将清空现有的多视图和当前集形象照并重新生成（其他分集的形象照不受影响），是否继续？',
      okText: '确定',
      cancelText: '取消',
      onOk() {
        batchGeneratePortraits(batchModel, true);
      },
    });
  };

  // 批量生成场景图：有缺正面图的场景时直接补缺；全部已有场景图时二次确认后全部重新生成（覆盖现有图）
  const runBatchGenerateScenes = async (force?: boolean) => {
    setIsBatchGeneratingScenes(true);
    try {
      await batchGenerateScenes(batchModel, undefined, { force });
    } finally {
      setIsBatchGeneratingScenes(false);
    }
  };
  const handleBatchGenerateScenes = () => {
    const allScenesHaveFront = displayedScenes.length > 0
      && displayedScenes.every(s => s.imageUrls?.[0] || s.imageAssetIds?.[0]);
    if (!allScenesHaveFront) {
      runBatchGenerateScenes();
      return;
    }
    Modal.confirm({
      title: '重新生成场景图',
      content: `当前集 ${displayedScenes.length} 个场景均已有场景图，将逐个重新生成正面图并覆盖现有正面图（其他视角图保留）。${isLocked ? batchWithEpisodesHint : ''}是否继续？`,
      okText: '确定',
      cancelText: '取消',
      // 不返回 Promise：批量任务耗时较长，确认后立即关弹窗，进度在按钮 loading 与任务面板查看
      onOk() {
        runBatchGenerateScenes(true);
      },
    });
  };

  const handleNext = () => {
    if (displayedCharacters.length > 0 || displayedScenes.length > 0) {
      setConfirmOpen(true);
    }
  };

  // 片段时长切换:30s 仅长片段模型(如 seedance2.5)支持,按模型配置的 duration.max 判断
  const handleDurationChange = (seconds: number) => {
    setEpisodeMaxDuration(seconds);
    if (seconds > 15) {
      const current = videoModels.find((m) => m.id === videoModel);
      if (current && (current.duration?.max ?? 15) < seconds) {
        message.warning('当前视频模型不支持 30s 片段,请在片段生成步骤切换到 seedance2.5 模型');
      }
    }
  };

  const handleConfirm = async () => {
    setConfirmLoading(true);
    setConfirmOpen(false);
    setCurrentStep(3);
    onStepChange?.(3);
    if (episodes.length === 0) {
      await generateEpisodes();
    }
    setConfirmLoading(false);
  };

  const openPreview = (images: string[], index: number, title: string) => {
    setPreviewImages(images);
    setPreviewIndex(index);
    setPreviewTitle(title);
    setPreviewOpen(true);
  };

  if (!script) {
    return (
      <Empty
        image={Empty.PRESENTED_IMAGE_SIMPLE}
        description="请先在步骤1输入剧本"
        className="text-text-muted"
      />
    );
  }

  return (
    <div className="space-y-8">
      {/* 加载状态 */}
      {isParsingScript && (
        <div className="flex items-center justify-center py-12">
          <div className="text-center">
            <Spin size="large" />
            <p className="mt-4 text-text-secondary">正在分析剧本内容...</p>
            <p className="text-xs text-text-muted mt-1">提取角色、场景和故事背景信息</p>
          </div>
        </div>
      )}

      {/* 剧本分解结果 */}
      {!isParsingScript && (displayedCharacters.length > 0 || displayedScenes.length > 0 || era) && (
        <motion.div
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          className="space-y-6"
        >
          {/* 锁定提示 */}
          {isLocked && (
            <div className="flex items-center gap-2 px-4 py-3 rounded-lg bg-amber-500/10 border border-amber-500/20 text-amber-500 text-sm">
              <Layers size={16} />
              <span>片段已生成，当前步骤锁定不可重新分解剧本；仍可批量生成/重新生成头像、形象照、场景图与道具图（不影响已生成片段，分镜参考图实时更新）。</span>
            </div>
          )}
          {/* Tab 导航 */}
          <Tabs
            activeKey={activeTab}
            onChange={setActiveTab}
            className="script-split-tabs"
            tabBarExtraContent={
              <div className="flex items-center gap-2">
                <Select
                  value={batchModel}
                  onChange={setBatchModel}
                  options={batchModelOptions.map((m) => ({
                    value: m.id,
                    label: m.name,
                    disabled: m.disabled,
                  }))}
                  size="small"
                  placeholder="图片模型" popupMatchSelectWidth={false} />
                <ModelPriceTag model={imageModels.find(m => m.id === batchModel)} />
                <Tooltip title="图片交付分辨率档位：1K 最快最省，2K 更清晰，4K 最清晰（单张重新生成同样按此档位）">
                  <Radio.Group
                    size="small"
                    value={imageResolutionTier}
                    onChange={(e) => setImageResolutionTier(e.target.value)}
                    options={[
                      { value: '1k', label: '1K' },
                      { value: '2k', label: '2K' },
                      { value: '4k', label: '4K' },
                    ]}
                    optionType="button"
                    buttonStyle="solid"
                  />
                </Tooltip>
                {activeTab === 'characters' && (
                  <>
                    {/* 批量头像/形象照不受「片段已生成」锁定：只覆盖角色资产图，片段数据不动 */}
                    <Button
                      size="small"
                      disabled={isParsingScript}
                      onClick={handleBatchGenerateAvatars}
                      icon={<User size={14} />}
                      className="border-border"
                    >
                      批量生成头像
                    </Button>
                    <Button
                      size="small"
                      disabled={isParsingScript || !displayedCharacters.some(c => c.avatarImages?.length)}
                      onClick={handleBatchGeneratePortraits}
                      icon={<Contact size={14} />}
                      className="border-border"
                    >
                      批量生成形象照
                    </Button>
                  </>
                )}
                {activeTab === 'scenes' && (
                  <Button
                    size="small"
                    loading={isBatchGeneratingScenes}
                    disabled={isParsingScript || displayedScenes.length === 0 || isBatchGeneratingScenes}
                    onClick={handleBatchGenerateScenes}
                    icon={<Image size={14} />}
                    className="border-border"
                  >
                    批量生成场景图
                  </Button>
                )}
                {activeTab === 'props' && (
                  <Button
                    size="small"
                    loading={isBatchGeneratingProps}
                    disabled={isParsingScript || displayedProps.length === 0 || isBatchGeneratingProps}
                    onClick={openPropConfirm}
                    icon={<Package size={14} />}
                    className="border-border"
                  >
                    批量生成道具图
                  </Button>
                )}
              </div>
            }
            items={[
              {
                key: 'characters',
                label: (
                  <div className="flex items-center gap-2">
                    <Users size={16} />
                    <span>角色 ({displayedCharacters.length})</span>
                  </div>
                ),
                children: (
                  <motion.div
                    initial={{ opacity: 0, y: 10 }}
                    animate={{ opacity: 1, y: 0 }}
                    className="space-y-4"
                  >
                    {displayedCharacters.length > 0 ? (
                      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
                        {displayedCharacters.map((character, index) => (
                          <motion.div
                            key={character.id}
                            initial={{ opacity: 0, y: 20 }}
                            animate={{ opacity: 1, y: 0 }}
                            transition={{ delay: index * 0.05 }}
                          >
                            <CharacterCard character={character} />
                          </motion.div>
                        ))}
                      </div>
                    ) : (
                      <Empty description="暂无角色数据" className="text-text-muted py-8" />
                    )}
                  </motion.div>
                ),
              },
              {
                key: 'scenes',
                label: (
                  <div className="flex items-center gap-2">
                    <MapPin size={16} />
                    <span>场景 ({displayedScenes.length})</span>
                  </div>
                ),
                children: (
                  <motion.div
                    initial={{ opacity: 0, y: 10 }}
                    animate={{ opacity: 1, y: 0 }}
                    className="space-y-4"
                  >
                    {displayedScenes.length > 0 ? (
                      <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-4">
                        {displayedScenes.map((scene, index) => (
                          <motion.div
                            key={scene.id}
                            initial={{ opacity: 0, y: 20 }}
                            animate={{ opacity: 1, y: 0 }}
                            transition={{ delay: index * 0.05 }}
                          >
                            <SceneCard scene={scene} />
                          </motion.div>
                        ))}
                      </div>
                    ) : (
                      <Empty description="暂无场景数据" className="text-text-muted py-8" />
                    )}
                  </motion.div>
                ),
              },
              {
                key: 'props',
                label: (
                  <div className="flex items-center gap-2">
                    <Package size={16} />
                    <span>道具 ({displayedProps.length})</span>
                  </div>
                ),
                children: (
                  <motion.div
                    initial={{ opacity: 0, y: 10 }}
                    animate={{ opacity: 1, y: 0 }}
                    className="space-y-4"
                  >
                    {displayedProps.length > 0 ? (
                      <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-4">
                        {displayedProps.map((prop, index) => (
                          <motion.div
                            key={prop.id}
                            initial={{ opacity: 0, y: 20 }}
                            animate={{ opacity: 1, y: 0 }}
                            transition={{ delay: index * 0.05 }}
                          >
                            <PropCard prop={prop} />
                          </motion.div>
                        ))}
                      </div>
                    ) : (
                      <Empty description="暂无道具数据" className="text-text-muted py-8" />
                    )}
                  </motion.div>
                ),
              },
              {
                key: 'relationships',
                label: (
                  <div className="flex items-center gap-2">
                    <Network size={16} />
                    <span>关系网</span>
                  </div>
                ),
                children: (
                  <motion.div
                    initial={{ opacity: 0, y: 10 }}
                    animate={{ opacity: 1, y: 0 }}
                  >
                    {displayedRelationships && displayedRelationships.relationships.length > 0 ? (
                      <RelationshipNetworkDisplay network={displayedRelationships} />
                    ) : (
                      <Empty description="暂无人际关系网数据" className="text-text-muted py-8" />
                    )}
                  </motion.div>
                ),
              },
              {
                key: 'era',
                label: (
                  <div className="flex items-center gap-2">
                    <Globe size={16} />
                    <span>故事背景</span>
                  </div>
                ),
                children: (
                  <motion.div
                    initial={{ opacity: 0, y: 10 }}
                    animate={{ opacity: 1, y: 0 }}
                  >
                    {era ? (
                      <EraDisplay era={era} />
                    ) : (
                      <Empty description="暂无故事背景数据" className="text-text-muted py-8" />
                    )}
                  </motion.div>
                ),
              },
            ]}
          />

          {/* 底部导航按钮 */}
          <div className="flex items-center justify-end gap-3 pt-4 border-t border-border">
            {!isLocked && activeTab !== 'characters' && (
              <>
                {activeTab === 'scenes' ? (
                  <Button
                    size="large"
                    onClick={() => setActiveTab('characters')}
                    className="border-border"
                  >
                    上一步角色确认
                  </Button>
                ) : activeTab === 'props' ? (
                  <Button
                    size="large"
                    onClick={() => setActiveTab('scenes')}
                    className="border-border"
                  >
                    上一步场景确认
                  </Button>
                ) : activeTab === 'relationships' ? (
                  <Button
                    size="large"
                    onClick={() => setActiveTab('props')}
                    className="border-border"
                  >
                    上一步道具确认
                  </Button>
                ) : (
                  <Button
                    size="large"
                    onClick={() => setActiveTab('relationships')}
                    className="border-border"
                  >
                    上一步关系网确定
                  </Button>
                )}
              </>
            )}

            {isLocked ? (
              <Button
                type="primary"
                size="large"
                disabled
                className="bg-gradient-to-r from-accent-primary to-accent-secondary border-0"
              >
                片段已生成
              </Button>
            ) : activeTab === 'characters' ? (
              <Button
                type="primary"
                size="large"
                onClick={() => setActiveTab('scenes')}
                icon={<ArrowRight size={18} />}
                iconPlacement="end"
                className="bg-gradient-to-r from-accent-primary to-accent-secondary border-0"
              >
                下一步场景确认
              </Button>
            ) : activeTab === 'scenes' ? (
              <Button
                type="primary"
                size="large"
                onClick={() => setActiveTab('props')}
                icon={<ArrowRight size={18} />}
                iconPlacement="end"
                className="bg-gradient-to-r from-accent-primary to-accent-secondary border-0"
              >
                下一步道具确认
              </Button>
            ) : activeTab === 'props' ? (
              <Button
                type="primary"
                size="large"
                onClick={() => setActiveTab('relationships')}
                icon={<ArrowRight size={18} />}
                iconPlacement="end"
                className="bg-gradient-to-r from-accent-primary to-accent-secondary border-0"
              >
                下一步关系网确定
              </Button>
            ) : activeTab === 'relationships' ? (
              <Button
                type="primary"
                size="large"
                onClick={() => setActiveTab('era')}
                icon={<ArrowRight size={18} />}
                iconPlacement="end"
                className="bg-gradient-to-r from-accent-primary to-accent-secondary border-0"
              >
                下一步故事背景确定
              </Button>
            ) : (
              <>
                {/* 片段生成模型选择(生成片段按钮前;与步骤4生成片段共用 textModel,
                    深度思考开关开启且模型为推理模型时，生成片段走流式并逐行展示思考过程) */}
                <div className="flex items-center gap-2">
                  <span className="text-xs text-text-muted whitespace-nowrap">文本模型:</span>
                  <Select
                    value={textModel}
                    onChange={setTextModel}
                    disabled={isGeneratingEpisodes}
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
                  <EpisodeDeepThinkingSwitch />
                </div>
                <Tooltip title="30s 仅支持 seedance2.5 模型" placement="top">
                  <Radio.Group
                    optionType="button"
                    buttonStyle="solid"
                    size="large"
                    value={episodeMaxDuration}
                    onChange={(e) => handleDurationChange(e.target.value)}
                    options={[
                      { value: 15, label: '15秒' },
                      { value: 30, label: '30秒' },
                    ]}
                  />
                </Tooltip>
                <Button
                  type="primary"
                  size="large"
                  onClick={handleNext}
                  icon={<ArrowRight size={18} />}
                  iconPlacement="end"
                  className="bg-gradient-to-r from-accent-primary to-accent-secondary border-0"
                >
                  生成片段
                </Button>
              </>
            )}
          </div>
        </motion.div>
      )}

      {/* 未解析状态 */}
      {!isParsingScript && displayedCharacters.length === 0 && displayedScenes.length === 0 && (
        <div className="text-center py-12 text-text-muted">
          <Layers size={48} className="mx-auto mb-4 opacity-50" />
          <p>剧本解析中，请稍候...</p>
        </div>
      )}

      {/* 资产确认弹窗 */}
      <Modal
        title="资产确认"
        open={confirmOpen}
        onOk={handleConfirm}
        onCancel={() => setConfirmOpen(false)}
        okText="确认进入下一步"
        cancelText="取消"
        confirmLoading={confirmLoading}
        width={900}
        styles={{ body: { maxHeight: '65vh', overflow: 'auto' } }}
      >
        <div className="space-y-6">
          {/* 角色资产 */}
          {displayedCharacters.length > 0 && (
            <div>
              <h3 className="text-sm font-semibold text-text-primary mb-3 flex items-center gap-2">
                <Users size={16} />
                角色资产（{displayedCharacters.length}）
              </h3>
              <div className="flex flex-col gap-3">
                {displayedCharacters.map((char) => (
                  <CharacterAssetPreview
                    key={char.id}
                    character={char}
                    projectId={currentProjectId}
                    onPreview={openPreview}
                  />
                ))}
              </div>
            </div>
          )}

          {/* 场景资产 */}
          {displayedScenes.length > 0 && (
            <div>
              <h3 className="text-sm font-semibold text-text-primary mb-3 flex items-center gap-2">
                <MapPin size={16} />
                场景资产（{displayedScenes.length}）
              </h3>
              <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 gap-3">
                {displayedScenes.map((scene) => (
                  <div key={scene.id} className="bg-bg-tertiary rounded-lg p-2 space-y-2">
                    <div className="text-xs font-medium text-text-primary truncate">{scene.name}</div>
                    {getSceneImageUrl(scene, 0) ? (
                      <img
                        src={getSceneImageUrl(scene, 0)}
                        alt={`${scene.name}场景图`}
                        className="w-full aspect-video object-cover rounded cursor-pointer hover:opacity-80 transition-opacity"
                        onClick={() => openPreview(
                          Array.from({ length: Math.max(scene.imageUrls?.length || 0, scene.imageAssetIds?.length || 0) })
                            .map((_, i) => getSceneImageUrl(scene, i))
                            .filter(Boolean),
                          0,
                          `${scene.name} - 场景图`
                        )}
                      />
                    ) : (
                      <div className="w-full aspect-video bg-bg-secondary rounded flex items-center justify-center text-[10px] text-text-muted">
                        待生成
                      </div>
                    )}
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* 道具资产 */}
          {displayedProps.length > 0 && (
            <div>
              <h3 className="text-sm font-semibold text-text-primary mb-3 flex items-center gap-2">
                <Package size={16} />
                道具资产（{displayedProps.length}）
              </h3>
              <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 gap-3">
                {displayedProps.map((prop) => (
                  <div key={prop.id} className="bg-bg-tertiary rounded-lg p-2 space-y-2">
                    <div className="text-xs font-medium text-text-primary truncate">{prop.name}</div>
                    {getPropImageUrl(prop, 0) ? (
                      <img
                        src={getPropImageUrl(prop, 0)}
                        alt={`${prop.name}道具图`}
                        className="w-full aspect-video object-cover rounded cursor-pointer hover:opacity-80 transition-opacity"
                        onClick={() => openPreview(
                          Array.from({ length: Math.max(prop.imageUrls?.length || 0, prop.imageAssetIds?.length || 0) })
                            .map((_, i) => getPropImageUrl(prop, i))
                            .filter(Boolean),
                          0,
                          `${prop.name} - 道具图`
                        )}
                      />
                    ) : (
                      <div className="w-full aspect-video bg-bg-secondary rounded flex items-center justify-center text-[10px] text-text-muted">
                        待生成
                      </div>
                    )}
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      </Modal>

      {/* 图片预览 */}
      <ImagePreview
        images={previewImages}
        visible={previewOpen}
        currentIndex={previewIndex}
        onClose={() => setPreviewOpen(false)}
        title={previewTitle}
      />

      {/* 批量生成道具图确认弹窗（与场景批量流程对齐） */}
      <Modal
        title={
          <div className="flex items-center gap-2">
            <Package size={18} className="text-accent-primary" />
            <span>批量生成道具图</span>
          </div>
        }
        open={propConfirmModalOpen}
        onOk={async () => {
          setPropConfirmModalOpen(false);
          setIsBatchGeneratingProps(true);
          try {
            await batchGenerateProps(batchModel, { force: propForceRegenerate });
          } finally {
            setIsBatchGeneratingProps(false);
          }
        }}
        onCancel={() => setPropConfirmModalOpen(false)}
        okText="确认生成"
        cancelText="取消"
      >
        <div className="py-4">
          {propForceRegenerate ? (
            <p className="text-sm text-text-secondary mb-4">
              当前集 {displayedProps.length} 个道具均已有图片，将全部重新生成并覆盖现有图片。{isLocked ? batchWithEpisodesHint : ''}
            </p>
          ) : (
            <p className="text-sm text-text-secondary mb-4">
              将为 {pendingPropCount} 个未生成道具各生成 {PROP_NUM_IMAGES} 张候选图片。
            </p>
          )}
          <div className="text-xs text-text-muted bg-bg-tertiary rounded p-2">
            生成任务将加入任务队列并发执行，可在任务面板中查看进度
          </div>
        </div>
      </Modal>
    </div>
  );
};
