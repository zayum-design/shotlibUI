import { useState, useCallback } from 'react';

export interface UseInstantPreviewReturn {
  previewModalOpen: boolean;
  setPreviewModalOpen: (v: boolean) => void;
  previewImages: string[];
  previewCurrentIndex: number;
  setPreviewCurrentIndex: (v: number | ((p: number) => number)) => void;
  previewTitle: string;
  openImagePreview: (imageUrl: string, title: string) => void;
  openSceneImagesPreview: (images: string[], title: string, startIndex?: number) => void;
  openSceneGridModal: (images: string[], title: string) => void;
  sceneGridModalOpen: boolean;
  setSceneGridModalOpen: (v: boolean) => void;
  sceneGridImages: string[];
  sceneGridTitle: string;
}

export const useInstantPreview = (): UseInstantPreviewReturn => {
  const [previewModalOpen, setPreviewModalOpen] = useState(false);
  const [previewImages, setPreviewImages] = useState<string[]>([]);
  const [previewCurrentIndex, setPreviewCurrentIndex] = useState(0);
  const [previewTitle, setPreviewTitle] = useState('');

  const [sceneGridModalOpen, setSceneGridModalOpen] = useState(false);
  const [sceneGridImages, setSceneGridImages] = useState<string[]>([]);
  const [sceneGridTitle, setSceneGridTitle] = useState('');

  const openImagePreview = useCallback((imageUrl: string, title: string) => {
    setPreviewImages([imageUrl]);
    setPreviewCurrentIndex(0);
    setPreviewTitle(title);
    setPreviewModalOpen(true);
  }, []);

  const openSceneImagesPreview = useCallback((images: string[], title: string, startIndex = 0) => {
    setPreviewImages(images);
    setPreviewCurrentIndex(startIndex);
    setPreviewTitle(title);
    setPreviewModalOpen(true);
  }, []);

  const openSceneGridModal = useCallback((images: string[], title: string) => {
    setSceneGridImages(images);
    setSceneGridTitle(title);
    setSceneGridModalOpen(true);
  }, []);

  return {
    previewModalOpen,
    setPreviewModalOpen,
    previewImages,
    previewCurrentIndex,
    setPreviewCurrentIndex,
    previewTitle,
    openImagePreview,
    openSceneImagesPreview,
    openSceneGridModal,
    sceneGridModalOpen,
    setSceneGridModalOpen,
    sceneGridImages,
    sceneGridTitle,
  };
};
