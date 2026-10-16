import { useState, useCallback } from 'react';

export function useImagePreview() {
  const [previewModalOpen, setPreviewModalOpen] = useState(false);
  const [previewImages, setPreviewImages] = useState<string[]>([]);
  const [previewCurrentIndex, setPreviewCurrentIndex] = useState(0);
  const [previewTitle, setPreviewTitle] = useState('');

  const openImagePreview = useCallback((imageUrl: string, title: string) => {
    setPreviewImages([imageUrl]);
    setPreviewCurrentIndex(0);
    setPreviewTitle(title);
    setPreviewModalOpen(true);
  }, []);

  const handlePreviewPrev = useCallback(() => {
    setPreviewCurrentIndex((prev) => (prev > 0 ? prev - 1 : previewImages.length - 1));
  }, [previewImages.length]);

  const handlePreviewNext = useCallback(() => {
    setPreviewCurrentIndex((prev) => (prev < previewImages.length - 1 ? prev + 1 : 0));
  }, [previewImages.length]);

  const closePreview = useCallback(() => {
    setPreviewModalOpen(false);
  }, []);

  return {
    previewModalOpen,
    setPreviewModalOpen,
    previewImages,
    previewCurrentIndex,
    previewTitle,
    openImagePreview,
    handlePreviewPrev,
    handlePreviewNext,
    closePreview,
  };
}
