import { useState, useRef, useCallback, useEffect } from "react";
import { Modal, Upload, Tabs, Spin, Button, message, Input } from "antd";
import type { UploadFile } from "antd";
import { Inbox, Plus, UserRound, Check, Music } from "lucide-react";
import { QRCodeSVG } from "qrcode.react";
import {
  listUserMaterials,
  listRealPersonGroups,
  startRealPersonVerification,
  pollRealPersonVerification,
  createRealPersonAsset,
  type UserMaterialItem,
  type RealPersonGroupItem,
  type RealPersonAssetItem,
} from '@/shared/api/userMaterialApi';
import { uploadFile } from "@/shared/utils/upload";

interface AvatarUploadDialogProps {
  open: boolean;
  onClose: () => void;
  onConfirm: (file: File) => Promise<void>;
  /** 多文件本地上传确认（multiple 为 true 时优先于 onConfirm） */
  onConfirmFiles?: (files: File[]) => Promise<void>;
  /** 是否显示"我的真人资产"tab */
  showAssetTab?: boolean;
  /** 选中资产后的回调（替代 onConfirm） */
  onSelectAsset?: (asset: UserMaterialItem) => Promise<void>;
  /** 多选真人资产回调（multiple 为 true 时优先于 onSelectAsset） */
  onSelectAssets?: (assets: UserMaterialItem[]) => Promise<void>;
  /** 是否显示"我的素材库"tab（character 类型） */
  showCharacterLibraryTab?: boolean;
  /** 选中素材库资产后的回调 */
  onSelectCharacterAsset?: (asset: UserMaterialItem) => Promise<void>;
  /** 多选素材库资产回调（multiple 为 true 时优先） */
  onSelectCharacterAssets?: (assets: UserMaterialItem[]) => Promise<void>;
  /** 是否显示"场景素材库"tab（scene 类型） */
  showSceneLibraryTab?: boolean;
  /** 场景素材库 tab 的查询类型（默认 'scene'；道具卡传 'prop' 展示道具素材） */
  sceneLibraryType?: string;
  /** 选中场景素材后的回调 */
  onSelectSceneAsset?: (asset: UserMaterialItem) => Promise<void>;
  /** 多选场景素材回调（multiple 为 true 时优先） */
  onSelectSceneAssets?: (assets: UserMaterialItem[]) => Promise<void>;
  /** 隐藏本地上传tab，只显示真人资产tab */
  hideLocalTab?: boolean;
  /** 本地上传允许视频/音频（默认仅图片） */
  allowMedia?: boolean;
  /** 多选模式：本地上传可多文件，素材库可多选（需配套 onConfirmFiles/onSelectXxxAssets 回调） */
  multiple?: boolean;
  /** 本地上传最大文件数（视频/音频/图片合计，multiple 为 true 时生效） */
  maxCount?: number;
  title?: string;
  okText?: string;
  uploadLabel?: string;
}

type TabKey = "local" | "my_assets" | "character_library" | "scene_library";
type AddStep = "idle" | "verifying" | "upload" | "creating";
type AddMode = "new_person" | "add_to_group";

export const AvatarUploadDialog: React.FC<AvatarUploadDialogProps> = ({
  open,
  onClose,
  onConfirm,
  onConfirmFiles,
  showAssetTab = false,
  onSelectAsset,
  onSelectAssets,
  showCharacterLibraryTab = false,
  onSelectCharacterAsset,
  onSelectCharacterAssets,
  showSceneLibraryTab = false,
  sceneLibraryType = "scene",
  onSelectSceneAsset,
  onSelectSceneAssets,
  hideLocalTab = false,
  allowMedia = false,
  multiple = false,
  maxCount = 9,
  title = "本地上传图片",
  okText = "确认上传",
  uploadLabel = "头像",
}) => {
  // ===== 本地上传状态 =====
  const [fileList, setFileList] = useState<UploadFile[]>([]);
  const [previewUrl, setPreviewUrl] = useState<string>("");
  const [uploading, setUploading] = useState(false);
  const objectUrlRef = useRef<string>("");
  const selectedFileRef = useRef<File | null>(null);
  /** 多文件模式：uid -> File */
  const selectedFilesRef = useRef<Map<string, File>>(new Map());

  // ===== Tab 状态 =====
  const [activeTab, setActiveTab] = useState<TabKey>("local");

  // 当 hideLocalTab 为 true 时，默认选中真人资产tab
  useEffect(() => {
    if (hideLocalTab) {
      setActiveTab("my_assets");
    }
  }, [hideLocalTab]);

  // ===== 真人资产状态（按真人分组，支持多个真人） =====
  const [realPersonGroups, setRealPersonGroups] = useState<
    RealPersonGroupItem[]
  >([]);
  const [loadingRealPerson, setLoadingRealPerson] = useState(false);
  const [selectedRealPersonAsset, setSelectedRealPersonAsset] =
    useState<RealPersonAssetItem | null>(null);
  /** 多选真人资产（multiple 为 true 时使用） */
  const [selectedRealPersonAssets, setSelectedRealPersonAssets] = useState<
    RealPersonAssetItem[]
  >([]);

  // ===== 添加真人资产子流程 =====
  const [addStep, setAddStep] = useState<AddStep>("idle");
  const [addMode, setAddMode] = useState<AddMode>("new_person");
  const [addTargetGroupId, setAddTargetGroupId] = useState<string>("");
  const [newPersonName, setNewPersonName] = useState<string>("");
  const [h5Url, setH5Url] = useState<string>("");
  const [addFileList, setAddFileList] = useState<UploadFile[]>([]);
  const [addPreviewUrl, setAddPreviewUrl] = useState("");
  const [addFile, setAddFile] = useState<File | null>(null);
  const addObjectUrlRef = useRef<string>("");
  const pollTimerRef = useRef<ReturnType<typeof setInterval> | undefined>(
    undefined,
  );

  const hasAssetTab = showAssetTab && !!onSelectAsset;

  // ===== 素材库状态（character 类型） =====
  const [characterAssets, setCharacterAssets] = useState<UserMaterialItem[]>([]);
  const [loadingCharacterAssets, setLoadingCharacterAssets] = useState(false);
  const [selectedCharacterAsset, setSelectedCharacterAsset] =
    useState<UserMaterialItem | null>(null);
  /** 多选素材库资产（multiple 为 true 时使用） */
  const [selectedCharacterAssets, setSelectedCharacterAssets] = useState<
    UserMaterialItem[]
  >([]);
  const hasCharacterLibraryTab =
    showCharacterLibraryTab && !!onSelectCharacterAsset;

  // ===== 场景素材库状态（scene 类型） =====
  const [sceneAssets, setSceneAssets] = useState<UserMaterialItem[]>([]);
  const [loadingSceneAssets, setLoadingSceneAssets] = useState(false);
  const [selectedSceneAsset, setSelectedSceneAsset] =
    useState<UserMaterialItem | null>(null);
  /** 多选场景素材（multiple 为 true 时使用） */
  const [selectedSceneAssets, setSelectedSceneAssets] = useState<
    UserMaterialItem[]
  >([]);
  const hasSceneLibraryTab = showSceneLibraryTab && !!onSelectSceneAsset;

  // 加载真人分组
  const loadRealPersonGroups = useCallback(async () => {
    setLoadingRealPerson(true);
    try {
      const res = await listRealPersonGroups();
      if (res.success && Array.isArray(res.data)) {
        setRealPersonGroups(res.data);
      }
    } catch {
      // 静默处理
    } finally {
      setLoadingRealPerson(false);
    }
  }, []);

  useEffect(() => {
    if (open && hasAssetTab) {
      loadRealPersonGroups();
    }
  }, [open, hasAssetTab, loadRealPersonGroups]);

  // 加载素材库列表（character 类型）
  const loadCharacterAssets = useCallback(async () => {
    setLoadingCharacterAssets(true);
    try {
      const res = await listUserMaterials("character");
      if (res.success && Array.isArray(res.data)) {
        setCharacterAssets(res.data);
      }
    } catch {
      // 静默处理
    } finally {
      setLoadingCharacterAssets(false);
    }
  }, []);

  useEffect(() => {
    if (open && hasCharacterLibraryTab) {
      loadCharacterAssets();
    }
  }, [open, hasCharacterLibraryTab, loadCharacterAssets]);

  // 加载场景素材库列表（scene 类型；道具卡传入 sceneLibraryType='prop'）
  const loadSceneAssets = useCallback(async () => {
    setLoadingSceneAssets(true);
    try {
      const res = await listUserMaterials(sceneLibraryType);
      if (res.success && Array.isArray(res.data)) {
        setSceneAssets(res.data);
      }
    } catch {
      // 静默处理
    } finally {
      setLoadingSceneAssets(false);
    }
  }, [sceneLibraryType]);

  useEffect(() => {
    if (open && hasSceneLibraryTab) {
      loadSceneAssets();
    }
  }, [open, hasSceneLibraryTab, loadSceneAssets]);

  // 清理
  const revokePreview = useCallback(() => {
    if (objectUrlRef.current) {
      URL.revokeObjectURL(objectUrlRef.current);
      objectUrlRef.current = "";
    }
  }, []);

  const revokeAddPreview = useCallback(() => {
    if (addObjectUrlRef.current) {
      URL.revokeObjectURL(addObjectUrlRef.current);
      addObjectUrlRef.current = "";
    }
  }, []);

  const resetAddFlow = () => {
    setAddStep("idle");
    setAddMode("new_person");
    setAddTargetGroupId("");
    setNewPersonName("");
    setH5Url("");
    revokeAddPreview();
    setAddFileList([]);
    setAddPreviewUrl("");
    setAddFile(null);
  };

  const resetAll = () => {
    revokePreview();
    revokeAddPreview();
    setFileList([]);
    setPreviewUrl("");
    selectedFileRef.current = null;
    selectedFilesRef.current.clear();
    setSelectedRealPersonAsset(null);
    setSelectedRealPersonAssets([]);
    setSelectedCharacterAsset(null);
    setSelectedCharacterAssets([]);
    setSelectedSceneAsset(null);
    setSelectedSceneAssets([]);
    resetAddFlow();
    if (pollTimerRef.current) clearInterval(pollTimerRef.current);
  };

  const handleClose = () => {
    resetAll();
    onClose();
  };

  // ===== 多选切换（素材库/真人/场景） =====
  const toggleInArray = <T extends { id: string | number }>(
    list: T[],
    item: T,
  ): T[] =>
    list.some((a) => a.id === item.id)
      ? list.filter((a) => a.id !== item.id)
      : [...list, item];

  const toggleCharacterAsset = (asset: UserMaterialItem) => {
    if (multiple) setSelectedCharacterAssets((prev) => toggleInArray(prev, asset));
    else setSelectedCharacterAsset(asset);
  };
  const toggleSceneAsset = (asset: UserMaterialItem) => {
    if (multiple) setSelectedSceneAssets((prev) => toggleInArray(prev, asset));
    else setSelectedSceneAsset(asset);
  };
  const toggleRealPersonAsset = (asset: RealPersonAssetItem) => {
    if (multiple) setSelectedRealPersonAssets((prev) => toggleInArray(prev, asset));
    else setSelectedRealPersonAsset(asset);
  };

  const isCharacterSelected = (asset: UserMaterialItem) =>
    multiple
      ? selectedCharacterAssets.some((a) => a.id === asset.id)
      : selectedCharacterAsset?.id === asset.id;
  const isSceneSelected = (asset: UserMaterialItem) =>
    multiple
      ? selectedSceneAssets.some((a) => a.id === asset.id)
      : selectedSceneAsset?.id === asset.id;
  const isRealPersonSelected = (asset: RealPersonAssetItem) =>
    multiple
      ? selectedRealPersonAssets.some((a) => a.id === asset.id)
      : selectedRealPersonAsset?.id === asset.id;

  // ===== 本地上传处理 =====
  const handleBeforeUpload = (file: File) => {
    const isMedia =
      file.type.startsWith("video/") || file.type.startsWith("audio/");
    if (!file.type.startsWith("image/") && !(allowMedia && isMedia)) {
      message.error(allowMedia ? "请上传图片、视频或音频文件" : "请上传图片文件");
      return Upload.LIST_IGNORE;
    }
    // 与后端上传限制一致：图片 10MB，视频/音频 50MB
    const maxMB = isMedia ? 50 : 10;
    if (file.size / 1024 / 1024 > maxMB) {
      message.error(`文件大小不能超过 ${maxMB}MB`);
      return Upload.LIST_IGNORE;
    }
    revokePreview();
    const url = URL.createObjectURL(file);
    if (multiple) {
      // 多文件：累计添加，总数（视频/音频/图片合计）不超过 maxCount
      if (selectedFilesRef.current.size >= maxCount) {
        URL.revokeObjectURL(url);
        message.warning(`最多只能上传 ${maxCount} 个文件`);
        return Upload.LIST_IGNORE;
      }
      const uid = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      selectedFilesRef.current.set(uid, file);
      setFileList((prev) => [
        ...prev,
        { uid, name: file.name, status: "done", url },
      ]);
      return false;
    }
    objectUrlRef.current = url;
    selectedFileRef.current = file;
    setPreviewUrl(url);
    setFileList([{ uid: "-1", name: file.name, status: "done" }]);
    return false;
  };

  const handleRemove = (file?: UploadFile) => {
    if (multiple && file) {
      selectedFilesRef.current.delete(file.uid);
      setFileList((prev) => prev.filter((f) => f.uid !== file.uid));
      if (file.url) URL.revokeObjectURL(file.url);
      return true;
    }
    revokePreview();
    setFileList([]);
    setPreviewUrl("");
    selectedFileRef.current = null;
    return true;
  };

  // ===== 确认按钮逻辑 =====
  const handleConfirm = async () => {
    // ===== 多选模式 =====
    if (multiple) {
      if (activeTab === "character_library" && onSelectCharacterAssets) {
        if (selectedCharacterAssets.length === 0) return;
        setUploading(true);
        try {
          await onSelectCharacterAssets(selectedCharacterAssets);
          // 成功后清空选中态：弹窗由父组件关闭但组件仍挂载，不清理会导致下次打开残留上次选择并重复添加
          resetAll();
        } catch (err: any) {
          message.error(err?.message || "操作失败");
        } finally {
          setUploading(false);
        }
        return;
      }
      if (activeTab === "scene_library" && onSelectSceneAssets) {
        if (selectedSceneAssets.length === 0) return;
        setUploading(true);
        try {
          await onSelectSceneAssets(selectedSceneAssets);
          resetAll();
        } catch (err: any) {
          message.error(err?.message || "操作失败");
        } finally {
          setUploading(false);
        }
        return;
      }
      if (activeTab === "my_assets" && onSelectAssets) {
        if (selectedRealPersonAssets.length === 0) return;
        const mapped: UserMaterialItem[] = selectedRealPersonAssets.map(
          (a) => ({
            id: a.id,
            userId: 0,
            assetType: "real_person",
            sourceUrl: a.sourceUrl,
            data: { assetId: a.assetId, groupId: a.groupId },
            name: a.name || "",
            createdAt: "",
            updatedAt: "",
          }),
        );
        setUploading(true);
        try {
          await onSelectAssets(mapped);
          resetAll();
        } catch (err: any) {
          message.error(err?.message || "操作失败");
        } finally {
          setUploading(false);
        }
        return;
      }
      // 多文件本地上传
      if (activeTab === "local" && onConfirmFiles) {
        const files = Array.from(selectedFilesRef.current.values());
        if (files.length === 0) {
          message.warning("请先选择文件");
          return;
        }
        setUploading(true);
        try {
          await onConfirmFiles(files);
          handleClose();
        } catch (err: any) {
          message.error(err?.message || "上传失败");
        } finally {
          setUploading(false);
        }
        return;
      }
    }

    // ===== 单选模式（原有逻辑） =====
    if (
      activeTab === "character_library" &&
      onSelectCharacterAsset &&
      selectedCharacterAsset
    ) {
      setUploading(true);
      try {
        await onSelectCharacterAsset(selectedCharacterAsset);
        resetAll();
      } catch (err: any) {
        message.error(err?.message || "操作失败");
      } finally {
        setUploading(false);
      }
      return;
    }

    if (activeTab === "scene_library" && onSelectSceneAsset && selectedSceneAsset) {
      setUploading(true);
      try {
        await onSelectSceneAsset(selectedSceneAsset);
        resetAll();
      } catch (err: any) {
        message.error(err?.message || "操作失败");
      } finally {
        setUploading(false);
      }
      return;
    }

    if (activeTab === "my_assets" && onSelectAsset && selectedRealPersonAsset) {
      // 映射成 UserMaterialItem 给外部，兼容 CharacterCard 的合规信息迁移逻辑
      // （外部依赖 asset.data.assetId / asset.data.groupId / asset.sourceUrl）
      const mapped: UserMaterialItem = {
        id: selectedRealPersonAsset.id,
        userId: 0,
        assetType: "real_person",
        sourceUrl: selectedRealPersonAsset.sourceUrl,
        data: {
          assetId: selectedRealPersonAsset.assetId,
          groupId: selectedRealPersonAsset.groupId,
        },
        name: selectedRealPersonAsset.name || "",
        createdAt: "",
        updatedAt: "",
      };
      setUploading(true);
      try {
        await onSelectAsset(mapped);
        resetAll();
      } catch (err: any) {
        message.error(err?.message || "操作失败");
      } finally {
        setUploading(false);
      }
      return;
    }

    // 本地上传
    const file = selectedFileRef.current;
    if (!file) {
      message.warning("请先选择文件");
      return;
    }
    setUploading(true);
    try {
      await onConfirm(file);
      handleClose();
    } catch (err: any) {
      message.error(err?.message || "上传失败");
    } finally {
      setUploading(false);
    }
  };

  const canConfirm = multiple
    ? activeTab === "my_assets"
      ? selectedRealPersonAssets.length > 0
      : activeTab === "character_library"
        ? selectedCharacterAssets.length > 0
        : activeTab === "scene_library"
          ? selectedSceneAssets.length > 0
          : selectedFilesRef.current.size > 0
    : activeTab === "my_assets"
      ? !!selectedRealPersonAsset
      : activeTab === "character_library"
        ? !!selectedCharacterAsset
        : activeTab === "scene_library"
          ? !!selectedSceneAsset
          : fileList.length > 0;

  // ===== 认证新真人（发起新一次真人认证 → 新 Asset Group） =====
  const handleStartNewPerson = async () => {
    setAddMode("new_person");
    setAddStep("verifying");
    setNewPersonName("");
    try {
      const res = await startRealPersonVerification();
      if (res.success && res.data?.h5Url) {
        setH5Url(res.data.h5Url);
        const sessionId = res.data.sessionId;
        // 轮询后端查询验证状态（后端 pending 时会主动向火山兜底查询）
        pollTimerRef.current = setInterval(async () => {
          try {
            const pollRes = await pollRealPersonVerification(sessionId);
            if (
              pollRes.success &&
              pollRes.data?.status === "completed" &&
              pollRes.data?.groupId
            ) {
              clearInterval(pollTimerRef.current);
              setAddTargetGroupId(pollRes.data.groupId);
              setAddStep("upload");
            } else if (pollRes.data?.status === "failed") {
              clearInterval(pollTimerRef.current);
              message.error(pollRes.data.errorMessage || "验证失败");
              resetAddFlow();
            }
          } catch {
            // 轮询出错，继续等待
          }
        }, 1500);
      } else {
        message.error(res.message || "启动验证失败");
        resetAddFlow();
      }
    } catch (err: any) {
      message.error(err?.message || "启动验证失败");
      resetAddFlow();
    }
  };

  // ===== 往已有真人组加照片（无需再次认证） =====
  const handleAddToGroup = (group: RealPersonGroupItem) => {
    setAddMode("add_to_group");
    setAddTargetGroupId(group.groupId);
    setAddStep("upload");
  };

  const handleAddFileSelect = (file: File) => {
    if (!file.type.startsWith("image/")) {
      message.error("请上传图片文件");
      return Upload.LIST_IGNORE;
    }
    revokeAddPreview();
    const url = URL.createObjectURL(file);
    addObjectUrlRef.current = url;
    setAddFile(file);
    setAddPreviewUrl(url);
    setAddFileList([{ uid: "-1", name: file.name, status: "done" }]);
    return false;
  };

  const handleSubmitAsset = async () => {
    if (!addFile || !addTargetGroupId) return;
    setAddStep("creating");
    try {
      // 先上传到我们的存储
      const uploadResult = await uploadFile(addFile, "drama", "real_person");
      // 再提交到火山真人资产组（新真人首张带名称用于建组）
      const name =
        addMode === "new_person"
          ? newPersonName.trim() || undefined
          : undefined;
      const res = await createRealPersonAsset(
        addTargetGroupId,
        uploadResult.url,
        name,
      );
      if (!res.success) {
        throw new Error(res.message || "添加失败");
      }
      message.success(
        addMode === "new_person" ? "真人形象添加成功" : "照片已添加到该真人",
      );
      resetAddFlow();
      loadRealPersonGroups();
    } catch (err: any) {
      message.error(err?.message || "添加失败");
      setAddStep("upload");
    }
  };

  const handleCancelAdd = () => {
    if (pollTimerRef.current) clearInterval(pollTimerRef.current);
    resetAddFlow();
  };

  // ===== 渲染：我的真人资产内容（按真人分组） =====
  const renderMyAssetsTab = () => {
    // 添加子流程
    if (addStep !== "idle") {
      return (
        <div className="flex flex-col items-center gap-4 py-6">
          {addStep === "verifying" && (
            <>
              <Spin size="large" />
              <p className="text-sm text-text-secondary">真人验证进行中</p>
              {h5Url && (
                <div className="p-3 bg-white rounded-lg">
                  <QRCodeSVG value={h5Url} size={160} level="M" />
                </div>
              )}
              <p className="text-xs text-text-muted text-center px-4">
                请使用手机扫码完成验证
              </p>
              {h5Url && (
                <Button size="small" onClick={() => window.open(h5Url, "_blank")}>
                  电脑端打开验证
                </Button>
              )}
              <Button size="small" onClick={handleCancelAdd}>
                取消
              </Button>
            </>
          )}

          {addStep === "upload" && (
            <>
              <p className="text-sm text-text-secondary font-medium">
                {addMode === "new_person"
                  ? "验证成功，请上传真人照片"
                  : "请上传该真人的新照片"}
              </p>
              <Upload.Dragger
                fileList={addFileList}
                beforeUpload={handleAddFileSelect}
                accept="image/*"
                maxCount={1}
                showUploadList={{
                  showPreviewIcon: false,
                  showRemoveIcon: true,
                }}
                onRemove={() => {
                  revokeAddPreview();
                  setAddFileList([]);
                  setAddPreviewUrl("");
                  setAddFile(null);
                }}
              >
                <div className="py-4">
                  <Inbox size={28} className="text-text-muted mx-auto mb-2" />
                  <p className="text-xs text-text-secondary">上传真人正面照</p>
                </div>
              </Upload.Dragger>
              {addPreviewUrl && (
                <div className="w-28 h-28 rounded-lg overflow-hidden border border-border">
                  <img
                    src={addPreviewUrl}
                    alt="预览"
                    className="w-full h-full object-cover"
                  />
                </div>
              )}
              {addMode === "new_person" && (
                <div className="w-full max-w-[260px]">
                  <p className="text-xs text-text-muted mb-1">
                    为这个真人起个名字（便于区分）
                  </p>
                  <Input
                    size="small"
                    placeholder="例如：本人、模特A"
                    value={newPersonName}
                    onChange={(e) => setNewPersonName(e.target.value)}
                  />
                </div>
              )}
              <div className="flex gap-2">
                <Button size="small" onClick={handleCancelAdd}>
                  取消
                </Button>
                <Button
                  size="small"
                  type="primary"
                  disabled={!addFile}
                  onClick={handleSubmitAsset}
                >
                  提交入库
                </Button>
              </div>
            </>
          )}

          {addStep === "creating" && (
            <>
              <Spin size="large" />
              <p className="text-sm text-text-secondary">正在处理资产入库...</p>
              <p className="text-xs text-text-muted">可能需要 1-2 分钟</p>
            </>
          )}
        </div>
      );
    }

    // 加载中
    if (loadingRealPerson) {
      return (
        <div className="flex items-center justify-center py-12">
          <Spin />
        </div>
      );
    }

    const totalAssets = realPersonGroups.reduce(
      (sum, g) => sum + (g.assets?.length || 0),
      0,
    );

    // 空状态
    if (realPersonGroups.length === 0 || totalAssets === 0) {
      return (
        <div className="flex flex-col items-center justify-center py-12 gap-3">
          <UserRound size={40} className="text-text-muted" />
          <p className="text-sm text-text-secondary">暂无真人资产</p>
          <Button
            type="primary"
            size="small"
            icon={<Plus size={14} />}
            onClick={handleStartNewPerson}
          >
            认证第一个真人
          </Button>
        </div>
      );
    }

    // 分组列表
    return (
      <div className="space-y-4">
        <div className="flex justify-end">
          <Button
            size="small"
            type="primary"
            ghost
            icon={<Plus size={14} />}
            onClick={handleStartNewPerson}
          >
            认证新真人
          </Button>
        </div>
        <div className="max-h-[320px] overflow-y-auto space-y-4 pr-1">
          {realPersonGroups.map((group) => (
            <div key={group.groupId}>
              <div className="flex items-center gap-2 mb-2">
                <span className="text-xs font-medium text-text-secondary">
                  {group.name || "未命名真人"}
                </span>
                <span className="text-[10px] text-text-muted">
                  {group.assets?.length || 0} 张
                </span>
              </div>
              <div className="grid grid-cols-4 gap-2">
                {group.assets.map((asset) => (
                  <div
                    key={asset.id}
                    className={`relative rounded-lg overflow-hidden border-2 cursor-pointer transition-all ${
                      isRealPersonSelected(asset)
                        ? "border-accent-primary shadow-sm shadow-accent-primary/20"
                        : "border-border hover:border-text-muted"
                    }`}
                    onClick={() => toggleRealPersonAsset(asset)}
                    style={{ aspectRatio: "1/1" }}
                  >
                    <img
                      src={asset.sourceUrl}
                      alt="真人资产"
                      className="w-full h-full object-cover"
                    />
                    {isRealPersonSelected(asset) && (
                      <div className="absolute top-1 right-1 w-5 h-5 bg-accent-primary rounded-full flex items-center justify-center">
                        <Check size={12} className="text-white" />
                      </div>
                    )}
                  </div>
                ))}
                {/* 组内加照片 */}
                <div
                  className="rounded-lg border-2 border-dashed border-border flex items-center justify-center cursor-pointer hover:border-text-muted transition-colors"
                  style={{ aspectRatio: "1/1" }}
                  onClick={() => handleAddToGroup(group)}
                  title="往该真人添加照片"
                >
                  <Plus size={18} className="text-text-muted" />
                </div>
              </div>
            </div>
          ))}
        </div>
      </div>
    );
  };

  // ===== 渲染：我的素材库内容（character 类型） =====
  const renderCharacterLibraryTab = () => {
    if (loadingCharacterAssets) {
      return (
        <div className="flex items-center justify-center py-12">
          <Spin />
        </div>
      );
    }

    if (characterAssets.length === 0) {
      return (
        <div className="flex flex-col items-center justify-center py-12 gap-3">
          <Inbox size={40} className="text-text-muted" />
          <p className="text-sm text-text-secondary">暂无素材</p>
          <p className="text-xs text-text-muted">
            请先在素材库中上传 character 类型图片
          </p>
        </div>
      );
    }

    return (
      <div className="grid grid-cols-3 gap-3 max-h-[340px] overflow-y-auto py-1">
        {characterAssets.map((asset) => (
          <div
            key={asset.id}
            className={`relative rounded-lg overflow-hidden border-2 cursor-pointer transition-all ${
              isCharacterSelected(asset)
                ? "border-accent-primary shadow-sm shadow-accent-primary/20"
                : "border-border hover:border-text-muted"
            }`}
            onClick={() => toggleCharacterAsset(asset)}
            style={{ aspectRatio: "1/1" }}
          >
            <img
              src={asset.sourceUrl}
              alt={asset.name || "素材"}
              className="w-full h-full object-cover"
            />
            {isCharacterSelected(asset) && (
              <div className="absolute top-1 right-1 w-5 h-5 bg-accent-primary rounded-full flex items-center justify-center">
                <Check size={12} className="text-white" />
              </div>
            )}
          </div>
        ))}
      </div>
    );
  };

  // ===== 渲染：场景素材库内容（scene 类型） =====
  const renderSceneLibraryTab = () => {
    if (loadingSceneAssets) {
      return (
        <div className="flex items-center justify-center py-12">
          <Spin />
        </div>
      );
    }

    if (sceneAssets.length === 0) {
      return (
        <div className="flex flex-col items-center justify-center py-12 gap-3">
          <Inbox size={40} className="text-text-muted" />
          <p className="text-sm text-text-secondary">暂无素材</p>
          <p className="text-xs text-text-muted">
            请先在素材库中上传 {sceneLibraryType} 类型图片
          </p>
        </div>
      );
    }

    return (
      <div className="grid grid-cols-3 gap-3 max-h-[340px] overflow-y-auto py-1">
        {sceneAssets.map((asset) => (
          <div
            key={asset.id}
            className={`relative rounded-lg overflow-hidden border-2 cursor-pointer transition-all ${
              isSceneSelected(asset)
                ? "border-accent-primary shadow-sm shadow-accent-primary/20"
                : "border-border hover:border-text-muted"
            }`}
            onClick={() => toggleSceneAsset(asset)}
            style={{ aspectRatio: "1/1" }}
          >
            <img
              src={asset.sourceUrl}
              alt={asset.name || "素材"}
              className="w-full h-full object-cover"
            />
            {isSceneSelected(asset) && (
              <div className="absolute top-1 right-1 w-5 h-5 bg-accent-primary rounded-full flex items-center justify-center">
                <Check size={12} className="text-white" />
              </div>
            )}
          </div>
        ))}
      </div>
    );
  };

  // ===== 主渲染 =====
  const tabItems: { key: TabKey; label: string; children: React.ReactNode }[] =
    [];

  // 第1位：本地上传
  if (!hideLocalTab) {
    tabItems.push({
      key: "local" as TabKey,
      label: "本地上传",
      children: (
        <div className="mt-2 flex flex-col gap-4">
          <Upload.Dragger
            fileList={fileList}
            beforeUpload={handleBeforeUpload}
            onRemove={handleRemove}
            accept={allowMedia ? "image/*,video/*,audio/*" : "image/*"}
            maxCount={multiple ? maxCount : 1}
            multiple={multiple}
            showUploadList={{ showPreviewIcon: false, showRemoveIcon: true }}
          >
            <div className="py-6">
              <Inbox size={36} className="text-text-muted mx-auto mb-3" />
              <p className="text-sm text-text-secondary">
                点击或拖拽{uploadLabel}文件到此区域
              </p>
              <p className="text-xs text-text-muted mt-1">
                {allowMedia
                  ? multiple
                    ? `支持图片、视频、音频格式，合计不超过 ${maxCount} 个；图片不超过 10MB，视频/音频不超过 50MB`
                    : "支持图片、视频、音频格式，图片不超过 10MB，视频/音频不超过 50MB"
                  : "支持 JPG、PNG、WebP 格式，大小不超过 10MB"}
              </p>
            </div>
          </Upload.Dragger>
          {previewUrl && (
            <div className="flex justify-center">
              {selectedFileRef.current?.type.startsWith("video/") ? (
                <video
                  src={previewUrl}
                  controls
                  className="max-h-40 rounded-lg border border-border bg-bg-tertiary"
                />
              ) : selectedFileRef.current?.type.startsWith("audio/") ? (
                <div className="flex w-full flex-col items-center gap-2 rounded-lg border border-border bg-bg-tertiary px-4 py-3">
                  <Music size={28} className="text-text-muted" />
                  <span className="max-w-full truncate text-xs text-text-secondary">
                    {selectedFileRef.current?.name}
                  </span>
                  <audio src={previewUrl} controls className="w-full" />
                </div>
              ) : (
                <div className="w-40 h-40 rounded-lg overflow-hidden border border-border bg-bg-tertiary">
                  <img
                    src={previewUrl}
                    alt="预览"
                    className="w-full h-full object-cover"
                  />
                </div>
              )}
            </div>
          )}
        </div>
      ),
    });
  }

  // 第2位：我的角色（character 类型素材库）
  if (hasCharacterLibraryTab) {
    tabItems.push({
      key: "character_library" as TabKey,
      label: "我的角色",
      children: <div className="mt-2">{renderCharacterLibraryTab()}</div>,
    });
  }

  // 场景素材库
  if (hasSceneLibraryTab) {
    tabItems.push({
      key: "scene_library" as TabKey,
      // tab 名称随素材类型走（默认场景，道具卡为道具）
      label: sceneLibraryType === "prop" ? "道具" : "场景",
      children: <div className="mt-2">{renderSceneLibraryTab()}</div>,
    });
  }

  if (hasAssetTab) {
    tabItems.push({
      key: "my_assets" as TabKey,
      label: "真人资产",
      children: <div className="mt-2">{renderMyAssetsTab()}</div>,
    });
  }

  return (
    <Modal
      title={title}
      open={open}
      onCancel={handleClose}
      onOk={handleConfirm}
      okText={okText}
      cancelText="取消"
      width={520}
      destroyOnHidden
      confirmLoading={uploading}
      okButtonProps={{ disabled: !canConfirm }}
    >
      <Tabs
        activeKey={activeTab}
        onChange={(key) => {
          setActiveTab(key as TabKey);
          setSelectedRealPersonAsset(null);
          setSelectedRealPersonAssets([]);
          setSelectedCharacterAsset(null);
          setSelectedCharacterAssets([]);
          setSelectedSceneAsset(null);
          setSelectedSceneAssets([]);
        }}
        items={tabItems}
      />
    </Modal>
  );
};
