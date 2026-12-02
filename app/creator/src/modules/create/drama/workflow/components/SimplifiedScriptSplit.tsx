import { useState, useMemo, useEffect } from 'react';
import { Button, Tabs, Select, Modal, Checkbox, Radio, Tooltip } from 'antd';
import { Users, MapPin, Globe, ArrowRight, Layers, Network, User, Contact, Image, RefreshCw, Package } from 'lucide-react';
import { motion } from 'framer-motion';
import { useWorkflowStore } from '../stores/workflowStore';
import { message } from '@/shared/utils/message';
import { CharacterCard } from '@/shared/components/ui/CharacterCard';
import { CharacterAssetPreview } from '@/shared/components/ui/CharacterAssetPreview';
import { SceneCard } from '@/shared/components/ui/SceneCard';
import { PropCard } from '@/shared/components/ui/PropCard';
import { EraDisplay } from '@/shared/components/ui/EraDisplay';
import { RelationshipNetworkDisplay } from '@/shared/components/ui/RelationshipNetworkDisplay';
import { ImagePreview } from '@/shared/components/ui/ImagePreview';
import { ModelPriceTag } from '@/shared/utils/modelPrice';
import { filterImageModelsByMode } from '@/shared/utils/imageModelCapability';
import { useResolvedImageUrls } from '../hooks/useWorkflowImageResolver';
import { filterEpisodeProps } from '../utils/workflowUtils';
import { isPortraitOfEpisode } from '../utils/portraitSlots';
import { PROP_NUM_IMAGES } from '../api/propApi';
import { ScriptDeepThinkingSwitch, EpisodeDeepThinkingSwitch } from './steps/ScriptInput';

interface SimplifiedScriptSplitProps {
  onNext: () => void;
}

export const SimplifiedScriptSplit: React.FC<SimplifiedScriptSplitProps> = ({
  onNext,
}) => {
  const {
    characters,
    scenes,
    props,
    era,
    relationshipNetwork,
    activeCharacterIds,
    activeSceneIds,
    activePropIds,
    currentStep,
    isGeneratingEpisodes,
    generateEpisodes,
    batchGenerateAvatars,
    batchGeneratePortraits,
    batchGenerateScenes,
    batchGenerateProps,
    imageModels,
    imageModel,
    currentProjectId,
    currentEpisodeNumber,
    script,
    episodes,
    parseScript,
    isParsingScript,
    textModel,
    textModels,
    setTextModel,
    imageResolutionTier,
    setImageResolutionTier,
  } = useWorkflowStore();
  const [activeTab, setActiveTab] = useState('characters');
  const [batchModel, setBatchModel] = useState(imageModel);

  // 批量模型下拉框按当前标签页的批量用途收窄候选：
  //   - 场景页 / 道具页：批量任务只有一种用途（纯文生图）→ 只列文生图模型
  //   - 角色页：批量头像(文生图)与批量形象照(图生图编辑)共用这一个下拉框，
  //     单一模型无法同时满足 → 列出全部模型，
  //     由 store 在实际生成时按用途各自解析（resolvePurposeImageModel）
  const batchModelOptions = useMemo(() => {
    if (activeTab === 'scenes' || activeTab === 'props') {
      return filterImageModelsByMode(imageModels, 'text2image');
    }
    return imageModels;
  }, [activeTab, imageModels]);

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

  // 批量生成道具图确认弹窗（流程与场景批量生成对齐）
  // 场景批量生成不再弹视角选择：固定只生成正面（正面是代表图与其他视角图的生成参考）
  // propForceRegenerate：全部道具已有图时，确认后走 force 全部重新生成（覆盖现有图）
  const [propConfirmModalOpen, setPropConfirmModalOpen] = useState(false);
  const [propForceRegenerate, setPropForceRegenerate] = useState(false);
  const [isBatchGeneratingProps, setIsBatchGeneratingProps] = useState(false);
  const [isBatchGeneratingScenes, setIsBatchGeneratingScenes] = useState(false);
  // 片段已生成时批量生成的说明文案（确认弹窗附带）：批量只覆盖资产图，片段数据不动，
  // 分镜参考图由 renderVisualPrompt 按角色/场景 ID 实时解析
  const episodesHint = (episodes || []).length > 0
    ? '已生成的片段不受影响，分镜中的参考图会实时更新为新图。'
    : '';
  // 形象照按当前集判定（与 store 的 clearDerivedImages / batchGeneratePortraits 同口径：
  // 未标记分集的旧数据对所有集可见，视作当前集）
  const episodeNumber = currentEpisodeNumber ?? 1;

  // 按当前分集活跃ID过滤（仅显示本集用到的角色和场景）
  // 当 activeCharacterIds 为空时：
  //   - 已到剧本分解步骤（currentStep >= 2）说明是功能上线前的旧分集数据（活跃ID缺失），
  //     回退按「名称出现在本集剧本中」匹配（≥2字，单字名命中率过高不参与），
  //     避免多集项目下其他分集新增的资产串进本分集列表
  //   - 如果还没生成剧本（currentStep < 2），说明是新分集，不应显示角色/场景
  const hasScriptParseData = activeCharacterIds?.length > 0 || activeSceneIds?.length > 0
    || currentStep >= 2;
  const matchNameInScript = (name?: string) => {
    const n = (name || '').trim();
    return n.length >= 2 && !!script?.includes(n);
  };
  const displayedCharacters = activeCharacterIds?.length
    ? characters.filter((c) => activeCharacterIds.includes(c.id))
    : (hasScriptParseData ? characters.filter((c) => matchNameInScript(c.name)) : []);
  const displayedScenes = activeSceneIds?.length
    ? scenes.filter((s) => activeSceneIds.includes(s.id))
    : (hasScriptParseData ? scenes.filter((s) => matchNameInScript(s.name)) : []);
  // 道具为项目级资产，按当前分集活跃ID过滤（与角色/场景同机制；旧数据回退按剧本匹配）
  // 未分解过的新分集（无活跃ID且未到分解步骤）不显示
  const displayedProps = activePropIds?.length || hasScriptParseData
    ? filterEpisodeProps(props, activePropIds, script)
    : [];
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
    () => (props || []).flatMap((p) => p.imageAssetIds || []).filter(Boolean) as string[],
    [props],
  );
  const { getUrl: getPropUrl } = useResolvedImageUrls(propAssetIds);
  const getPropImageUrl = (prop: typeof displayedProps[number], index: number) =>
    getPropUrl(prop.imageAssetIds?.[index]) || prop.imageUrls?.[index] || '';

  const displayedRelationships = activeCharacterIds?.length && relationshipNetwork
      ? {
          ...relationshipNetwork,
          relationships: relationshipNetwork.relationships.filter(
            (rel) =>
              activeCharacterIds.includes(rel.fromCharacterId) &&
              activeCharacterIds.includes(rel.toCharacterId)
          ),
        }
      : relationshipNetwork;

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
          {episodesHint && (
            <p className="text-xs text-text-muted">
              {episodesHint}勾选后，分镜引用的多视图/当前集形象照会暂时无图，需重新生成形象照恢复；其他分集的形象照保留不动。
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
      content: episodesHint
        ? `将清空现有的多视图和当前集形象照并重新生成（其他分集的形象照不受影响）。${episodesHint}重新生成完成前，分镜引用的多视图/当前集形象照暂无图。是否继续？`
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
      content: `当前集 ${displayedScenes.length} 个场景均已有场景图，将逐个重新生成正面图并覆盖现有正面图（其他视角图保留）。${episodesHint}是否继续？`,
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

  const handleConfirm = async () => {
    setConfirmLoading(true);
    setConfirmOpen(false);
    await generateEpisodes();
    onNext();
    setConfirmLoading(false);
  };

  const openPreview = (images: string[], index: number, title: string) => {
    setPreviewImages(images);
    setPreviewIndex(index);
    setPreviewTitle(title);
    setPreviewOpen(true);
  };

  // 重新分解剧本：按当前剧本重新分解角色/场景/人物关系。
  // 同名角色/场景复用已有 id 与已生成图片（项目级资产跨集共享），新剧本未出现的旧资产保留为非活跃。
  const handleReparse = () => {
    if (!script.trim()) {
      message.warning('剧本内容为空，请先返回上一步生成剧本');
      return;
    }
    const hasEpisodes = (episodes || []).length > 0;
    Modal.confirm({
      title: '确认重新分解剧本？',
      content: hasEpisodes
        ? '重新分解剧本将清空已生成的片段数据，此操作不可恢复。'
        : '将按当前剧本重新分解角色、场景与人物关系，重复的角色/场景会自动复用已有图片。',
      okText: '确认重新分解',
      cancelText: '取消',
      okButtonProps: hasEpisodes ? { danger: true } : undefined,
      onOk: () => {
        parseScript({ replace: true });
      },
    });
  };

  return (
    <div className="space-y-8">
      <motion.div
        initial={{ opacity: 0 }}
        animate={{ opacity: 1 }}
        className="space-y-6"
      >
        {/* 说明提示 + 重新分解 */}
        <div className="flex items-center justify-between gap-2 px-4 py-3 rounded-lg bg-blue-500/10 border border-blue-500/20 text-blue-400 text-sm max-md:flex-col max-md:items-start">
          <div className="flex items-center gap-2">
            <Layers size={16} />
            <span>
              已自动复用上一集中重复的角色和场景，仅展示本集使用到的资产
            </span>
          </div>
          <div className="flex items-center gap-2 flex-shrink-0">
            {/* 剧本分解模型选择(重新分解剧本按钮前;与步骤2分解共用 textModel) */}
            <span className="text-xs whitespace-nowrap opacity-80">分解模型:</span>
            <Select
              value={textModel}
              onChange={setTextModel}
              disabled={isParsingScript}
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
            <ScriptDeepThinkingSwitch />
            <Button
              size="small"
              onClick={handleReparse}
              loading={isParsingScript}
              icon={<RefreshCw size={13} />}
              className="border-blue-500/30 text-blue-400 hover:text-blue-300"
            >
              重新分解剧本
            </Button>
          </div>
        </div>

        {/* Tab 导航 */}
        <Tabs
          activeKey={activeTab}
          onChange={setActiveTab}
          className="script-split-tabs"
          tabBarExtraContent={
            (activeTab === 'characters' || activeTab === 'scenes' || activeTab === 'props') && (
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
                    <Button
                      size="small"
                      onClick={handleBatchGenerateAvatars}
                      icon={<User size={14} />}
                      className="border-border"
                    >
                      批量生成头像
                    </Button>
                    <Button
                      size="small"
                      disabled={!displayedCharacters.some(c => c.avatarImages?.length)}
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
                    disabled={displayedScenes.length === 0 || isBatchGeneratingScenes}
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
                    disabled={displayedProps.length === 0 || isBatchGeneratingProps}
                    onClick={openPropConfirm}
                    icon={<Package size={14} />}
                    className="border-border"
                  >
                    批量生成道具图
                  </Button>
                )}
              </div>
            )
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
                    <p className="text-xs text-text-muted py-8 text-center">
                      暂无角色数据
                    </p>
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
                    <p className="text-xs text-text-muted py-8 text-center">
                      暂无场景数据
                    </p>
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
                    <p className="text-xs text-text-muted py-8 text-center">
                      暂无道具数据
                    </p>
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
                  {displayedRelationships &&
                  displayedRelationships.relationships.length > 0 ? (
                    <RelationshipNetworkDisplay
                      network={displayedRelationships}
                    />
                  ) : (
                    <p className="text-xs text-text-muted py-8 text-center">
                      暂无人际关系网数据
                    </p>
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
                    <p className="text-xs text-text-muted py-8 text-center">
                      暂无故事背景数据
                    </p>
                  )}
                </motion.div>
              ),
            },
          ]}
        />

        {/* 底部导航按钮 */}
        <div className="flex items-center justify-end gap-3 pt-4 border-t border-border">
          {activeTab !== 'characters' && (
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

          {activeTab === 'characters' ? (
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
              {/* 片段生成模型选择(生成片段按钮前;与第1集步骤3/步骤4共用 textModel) */}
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
              <Button
                type="primary"
                size="large"
                onClick={handleNext}
                loading={isGeneratingEpisodes || confirmLoading}
                icon={<ArrowRight size={18} />}
                iconPlacement="end"
                className="bg-gradient-to-r from-accent-primary to-accent-secondary border-0"
              >
                {isGeneratingEpisodes ? '正在生成片段...' : '生成片段'}
              </Button>
            </>
          )}
        </div>
      </motion.div>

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
              当前集 {displayedProps.length} 个道具均已有图片，将全部重新生成并覆盖现有图片。{episodesHint}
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
