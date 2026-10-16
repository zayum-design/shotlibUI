import { useEffect, useRef, useState } from 'react';
import { buildUrl, getMemberTokenFromCookie } from '@/shared/config/api';
import { message } from '../../../utils/message';

/**
 * 角色 TTS 预览音频 hook：
 * - 监听 ttsSpeakerId 变化时加载预览音频
 * - 提供鼠标 hover 预览/停止预览能力
 * - 自动管理 blob URL 的生命周期
 */
export function useCharacterTTSPreview(ttsSpeakerId?: string) {
  const [isLoadingTTSPreview, setIsLoadingTTSPreview] = useState(false);
  const [ttsPreviewUrl, setTtsPreviewUrl] = useState<string>('');

  const ttsBlobUrlRef = useRef<string>('');
  const ttsCurrentAudioRef = useRef<HTMLAudioElement | undefined>(undefined);

  // 音色选项：鼠标移到喇叭图标立即播放，移出停止
  const stopTTSHoverPlayback = () => {
    if (ttsCurrentAudioRef.current) {
      ttsCurrentAudioRef.current.pause();
      ttsCurrentAudioRef.current = undefined;
    }
  };

  const handleVoiceSpeakerEnter = (speakerId: string) => {
    stopTTSHoverPlayback();
    const url = buildUrl(`/api/creator/tts/preview/${encodeURIComponent(speakerId)}`);
    const token = getMemberTokenFromCookie();
    fetch(url, {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    })
      .then(async (res) => {
        if (!res.ok) return;
        const blob = await res.blob();
        const blobUrl = URL.createObjectURL(blob);
        const audio = new Audio(blobUrl);
        audio.addEventListener('ended', () => {
          URL.revokeObjectURL(blobUrl);
        });
        audio.addEventListener('error', () => {
          URL.revokeObjectURL(blobUrl);
        });
        ttsCurrentAudioRef.current = audio;
        audio.play().catch(() => {});
      })
      .catch(() => {});
  };

  const handleVoiceSpeakerLeave = () => {
    stopTTSHoverPlayback();
  };

  // 加载 TTS 预览音频
  useEffect(() => {
    if (!ttsSpeakerId) {
      setTtsPreviewUrl('');
      setIsLoadingTTSPreview(false);
      return;
    }
    setIsLoadingTTSPreview(true);
    const url = buildUrl(`/api/creator/tts/preview/${encodeURIComponent(ttsSpeakerId)}`);
    const token = getMemberTokenFromCookie();
    // 先 fetch 触发后端生成（如果不存在），等响应到达后再显示播放器
    fetch(url, {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    })
      .then(async (res) => {
        if (!res.ok) {
          const errorText = await res.text().catch(() => '预览音频加载失败');
          console.error('[TTS 预览] 加载失败:', res.status, errorText);
          message.error(errorText);
          setTtsPreviewUrl('');
          return;
        }
        // 将音频数据转为 blob URL，避免 audio 标签直接请求 API 时的鉴权问题
        const blob = await res.blob();
        const blobUrl = URL.createObjectURL(blob);
        if (ttsBlobUrlRef.current) {
          URL.revokeObjectURL(ttsBlobUrlRef.current);
        }
        ttsBlobUrlRef.current = blobUrl;
        setTtsPreviewUrl(blobUrl);
      })
      .catch((err) => {
        console.error('[TTS 预览] 请求异常:', err);
        message.error('预览音频请求失败');
        setTtsPreviewUrl('');
      })
      .finally(() => {
        setIsLoadingTTSPreview(false);
      });

    return () => {
      if (ttsBlobUrlRef.current) {
        URL.revokeObjectURL(ttsBlobUrlRef.current);
        ttsBlobUrlRef.current = '';
      }
    };
  }, [ttsSpeakerId]);

  return {
    isLoadingTTSPreview,
    ttsPreviewUrl,
    setTtsPreviewUrl,
    handleVoiceSpeakerEnter,
    handleVoiceSpeakerLeave,
  };
}
