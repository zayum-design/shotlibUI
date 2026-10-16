import { useState, useRef, useCallback, useMemo, useEffect } from 'react';
import { useWorkflowStore } from '@/modules/create/drama/workflow/stores/workflowStore';
import { loggedFetch } from '@/shared/config/api';
import { message } from '../../../../../shared/utils/message';

export function useInstantTTS() {
  const { ttsVoices, isLoadingTTSVoices, loadTTSVoices } = useWorkflowStore();
  const [ttsLoadingCharId, setTtsLoadingCharId] = useState<string | null>(null);
  const [ttsPreviewUrls, setTtsPreviewUrls] = useState<Record<string, string>>({});
  const ttsBlobUrlsRef = useRef<Record<string, string>>({});

  // 加载 TTS 预览音频（参考 CharacterCard useEffect 中的 fetch 逻辑）
  const loadTTSPreview = useCallback(async (charId: string, speakerId: string) => {
    // 清理旧 blob URL
    if (ttsBlobUrlsRef.current[charId]) {
      URL.revokeObjectURL(ttsBlobUrlsRef.current[charId]);
      delete ttsBlobUrlsRef.current[charId];
    }

    setTtsLoadingCharId(charId);
    setTtsPreviewUrls((prev) => {
      const next = { ...prev };
      delete next[charId];
      return next;
    });

    try {
      // 响应为音频 blob:loggedFetch 克隆尝试 JSON 失败不影响原始响应读取
      const res = await loggedFetch(
        `/api/creator/tts/preview/${encodeURIComponent(speakerId)}`,
        { source: 'ai-model', vendor: 'volcengine' },
      );

      if (!res.ok) {
        const errorText = await res.text().catch(() => '预览音频加载失败');
        console.error('[TTS 预览] 加载失败:', res.status, errorText);
        message.error(errorText);
        return;
      }

      const blob = await res.blob();
      const blobUrl = URL.createObjectURL(blob);
      ttsBlobUrlsRef.current[charId] = blobUrl;
      setTtsPreviewUrls((prev) => ({ ...prev, [charId]: blobUrl }));
    } catch (err) {
      console.error('[TTS 预览] 请求异常:', err);
      message.error('预览音频请求失败');
    } finally {
      setTtsLoadingCharId(null);
    }
  }, []);

  // TTS 音色 map（按 speaker_id 索引）
  const ttsVoiceMap = useMemo(() => {
    const map: Record<string, { speaker_id: string; name: string; category: string; language: string; dialect: string; features: string; gender: string }> = {};
    for (const v of ttsVoices) {
      map[v.speaker_id] = v;
    }
    return map;
  }, [ttsVoices]);

  // 组件卸载时清理所有 TTS blob URL（参考 CharacterCard useEffect 的 cleanup）
  useEffect(() => {
    return () => {
      const blobUrls = ttsBlobUrlsRef.current;
      for (const key of Object.keys(blobUrls)) {
        URL.revokeObjectURL(blobUrls[key]);
      }
      ttsBlobUrlsRef.current = {};
    };
  }, []);

  return {
    ttsVoices,
    isLoadingTTSVoices,
    loadTTSVoices,
    ttsLoadingCharId,
    setTtsLoadingCharId,
    ttsPreviewUrls,
    setTtsPreviewUrls,
    ttsBlobUrlsRef,
    loadTTSPreview,
    ttsVoiceMap,
  };
}
