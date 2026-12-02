import { useEffect, useRef, useState } from 'react';
import { Modal, Spin, Button } from 'antd';
import { Crop } from 'lucide-react';
import ReactCrop, {
  type Crop as CropType,
  type PixelCrop,
  centerCrop,
  makeAspectCrop,
  cropToCanvas,
} from 'react-image-crop';
import 'react-image-crop/dist/ReactCrop.css';
import { message } from '@/shared/utils/message';
import { readImageAsObjectUrl } from '@/shared/utils/upload';

interface AvatarCropDialogProps {
  open: boolean;
  /** 原图片地址（本站 uploads/ 路径） */
  imageUrl: string;
  title?: string;
  onClose: () => void;
  /**
   * 确认裁剪：携带裁剪后的 Blob 与 MIME 类型（与原图扩展名匹配）。
   * 返回的 Promise 在 OSS 覆盖保存完成后才 resolve——弹窗据此保持 loading，
   * 不提前关闭；reject 时弹窗保留，由调用方提示错误。
   */
  onConfirm: (blob: Blob, mime: string) => Promise<void>;
}

/** 生成居中方形裁剪框（百分比单位，随图片尺寸自适应） */
function centerSquareCrop(width: number, height: number): CropType {
  return centerCrop(
    makeAspectCrop({ unit: '%', width: 80 }, 1, width, height),
    width,
    height,
  );
}

/**
 * 头像裁剪弹窗（step3 角色头像）
 *
 * 裁剪交互使用 react-image-crop（4.1k stars、无依赖、React 生态最广泛使用的裁剪框之一）：
 * 裁剪框直接画在图片上，拖动/拉伸/触屏由库处理，不受图片 onLoad 时机影响。
 * 图片经后端同源读图接口加载（readImageAsObjectUrl），canvas 全程同源无跨域污染。
 */
export const AvatarCropDialog: React.FC<AvatarCropDialogProps> = ({
  open,
  imageUrl,
  title = '裁剪头像',
  onClose,
  onConfirm,
}) => {
  const [objectUrl, setObjectUrl] = useState('');
  const [loading, setLoading] = useState(true);
  const [confirming, setConfirming] = useState(false);
  const [crop, setCrop] = useState<CropType | undefined>(undefined);
  const [completedCrop, setCompletedCrop] = useState<PixelCrop | null>(null);
  const imgRef = useRef<HTMLImageElement | null>(null);
  const objectUrlRef = useRef('');

  // 打开时经后端同源读图拿到 blob URL，交给自己的 <img> 加载
  useEffect(() => {
    if (!open || !imageUrl) return;
    let url = '';
    let cancelled = false;
    setLoading(true);
    setCrop(undefined);
    setCompletedCrop(null);
    (async () => {
      try {
        url = await readImageAsObjectUrl(imageUrl);
        if (cancelled) {
          URL.revokeObjectURL(url);
          return;
        }
        objectUrlRef.current = url;
        setObjectUrl(url);
      } catch (e) {
        if (!cancelled) {
          message.error(e instanceof Error ? e.message : '图片加载失败');
          setLoading(false);
        }
      }
    })();
    return () => {
      cancelled = true;
      if (objectUrlRef.current) {
        URL.revokeObjectURL(objectUrlRef.current);
        objectUrlRef.current = '';
      }
    };
  }, [open, imageUrl]);

  /** 图片加载完成：按原图尺寸初始化居中方形裁剪框 */
  const handleImageLoad = (e: React.SyntheticEvent<HTMLImageElement>) => {
    const { width, height } = e.currentTarget;
    if (!width || !height) return;
    setCrop(centerSquareCrop(width, height));
    setLoading(false);
  };

  /** 确认裁剪：用库的 cropToCanvas 按原图像素导出 Blob */
  const handleConfirm = async () => {
    const img = imgRef.current;
    const pixelCrop = completedCrop;
    if (!img || !pixelCrop?.width || !pixelCrop.height) return;
    setConfirming(true);
    try {
      const canvas = document.createElement('canvas');
      await cropToCanvas(img, canvas, pixelCrop);

      // 导出格式与原图扩展名匹配（覆盖上传保持原文件名，编码须一致）
      const ext = (imageUrl.split('?')[0].split('.').pop() || '').toLowerCase();
      const mime = ext === 'png' ? 'image/png' : ext === 'webp' ? 'image/webp' : 'image/jpeg';
      const blob = await new Promise<Blob | null>((resolve) =>
        canvas.toBlob(resolve, mime, mime === 'image/jpeg' ? 0.92 : undefined),
      );
      if (!blob) throw new Error('裁剪导出失败');
      // 等待调用方完成 OSS 覆盖保存（含版本号落库）后再结束 loading、关闭弹窗
      await onConfirm(blob, mime);
      onClose();
    } catch (e) {
      // 保存失败：弹窗保留，让用户可以重试；错误信息由调用方提示
      console.error('[AvatarCropDialog] 裁剪保存失败:', e);
    } finally {
      setConfirming(false);
    }
  };

  return (
    <Modal
      open={open}
      title={
        <span className="flex items-center gap-2">
          <Crop size={16} />
          {title}
        </span>
      }
      width={560}
      onCancel={onClose}
      destroyOnClose
      footer={[
        <Button key="cancel" onClick={onClose}>
          取消
        </Button>,
        <Button
          key="ok"
          type="primary"
          loading={confirming}
          disabled={loading || !crop?.width || !completedCrop?.width}
          onClick={handleConfirm}
        >
          确认裁剪
        </Button>,
      ]}
    >
      <div className="relative min-h-[200px] flex items-center justify-center">
        {loading && (
          <div className="absolute inset-0 z-10 flex items-center justify-center">
            <Spin tip="图片加载中..." />
          </div>
        )}
        {objectUrl && (
          <ReactCrop
            crop={crop}
            onChange={(pixelCrop) => setCrop(pixelCrop)}
            onComplete={(pixelCrop) => setCompletedCrop(pixelCrop)}
            aspect={1}
            keepSelection
            ruleOfThirds
            className="max-h-[420px] overflow-auto"
          >
            <img
              ref={imgRef}
              src={objectUrl}
              alt="头像裁剪"
              className="max-h-[420px] object-contain"
              onLoad={handleImageLoad}
              onError={() => {
                message.error('图片加载失败');
                setLoading(false);
              }}
            />
          </ReactCrop>
        )}
      </div>
    </Modal>
  );
};
