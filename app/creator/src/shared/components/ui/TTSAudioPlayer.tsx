import React, { useCallback } from 'react';
import { buildUrl, getMemberTokenFromCookie } from '@/shared/config/api';

interface TTSAudioPlayerProps {
  speakerId: string;
  className?: string;
}

/**
 * TTS 音色播放按钮组件
 * 提供点击播放音色的功能，内部通过 fetch 获取音频 blob 再播放，
 * 这样可以正确处理错误响应（如 404、401 等），避免浏览器以不支持的源报错。
 */
export const TTSAudioPlayer: React.FC<TTSAudioPlayerProps> = ({
  speakerId,
  className,
}) => {
  const handlePlay = useCallback(
    (e: React.MouseEvent) => {
      e.preventDefault();
      e.stopPropagation();

      const audioUrl = buildUrl(`/api/creator/tts/preview/${encodeURIComponent(speakerId)}`);
      const token = getMemberTokenFromCookie();
      console.log('[TTS] Fetching audio:', audioUrl);

      fetch(audioUrl, {
        headers: token ? { Authorization: `Bearer ${token}` } : {},
      })
        .then(async (res) => {
          if (!res.ok) {
            const errorText = await res.text().catch(() => 'Unknown error');
            console.error('[TTS] Audio fetch failed:', res.status, errorText);
            return;
          }
          const blob = await res.blob();
          const objectUrl = URL.createObjectURL(blob);
          const audio = new Audio(objectUrl);
          audio.addEventListener('error', (err) => {
            console.error('[TTS] Audio play error:', err);
          });
          audio.addEventListener('ended', () => {
            URL.revokeObjectURL(objectUrl);
          });
          await audio.play();
        })
        .catch((err) => {
          console.error('[TTS] Audio fetch error:', err);
        });
    },
    [speakerId]
  );

  return (
    <span
      className={`tts-speaker-btn inline-flex items-center justify-center ml-0.5 w-4 h-4 rounded-full bg-accent-primary/40 hover:bg-accent-primary/70 cursor-pointer transition-colors ${className || ''}`}
      data-tts-speaker-id={speakerId}
      title="播放音色"
      onClick={handlePlay}
    >
      <svg
        className="tts-speaker-play"
        width="10"
        height="10"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="2.5"
      >
        <polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"></polygon>
        <path d="M15.54 8.46a5 5 0 0 1 0 7.07"></path>
      </svg>
      <svg
        className="tts-speaker-stop"
        width="10"
        height="10"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="2.5"
        style={{ display: 'none' }}
      >
        <rect x="6" y="6" width="12" height="12" rx="1"></rect>
      </svg>
    </span>
  );
};