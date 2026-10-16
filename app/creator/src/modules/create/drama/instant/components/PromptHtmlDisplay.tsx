import React, { useRef, useState, useCallback, useEffect } from 'react';
import { buildUrl, getMemberTokenFromCookie } from '@/shared/config/api';
import { HoverImagePreview, type HoverPreviewState } from '@/shared/components/ui/HoverImagePreview';

interface PromptHtmlDisplayProps {
  html: string;
  className?: string;
}

// 渲染 renderPromptHtml 生成的 HTML，并在 pill 上 hover 时弹出放大预览
export const PromptHtmlDisplay: React.FC<PromptHtmlDisplayProps> = ({
  html,
  className,
}) => {
  const containerRef = useRef<HTMLDivElement>(null);
  const hoverPillRef = useRef<HTMLElement | null>(null);
  const playingAudioRef = useRef<{ audio: HTMLAudioElement; btn: HTMLElement } | null>(null);
  const [preview, setPreview] = useState<HoverPreviewState | null>(null);

  // 预览显示期间，在 document 层监听 mousemove，
  // 鼠标一旦离开当前 pill（滑出 pill / 离开容器 / pill 被移除）立即关闭预览。
  useEffect(() => {
    if (!preview) return;
    const handleDocMouseMove = (ev: MouseEvent) => {
      const pill = hoverPillRef.current;
      if (!pill || !document.contains(pill)) {
        hoverPillRef.current = null;
        setPreview(null);
        return;
      }
      const rect = pill.getBoundingClientRect();
      const tol = 2;
      const inside =
        ev.clientX >= rect.left - tol &&
        ev.clientX <= rect.right + tol &&
        ev.clientY >= rect.top - tol &&
        ev.clientY <= rect.bottom + tol;
      if (!inside) {
        hoverPillRef.current = null;
        setPreview(null);
      }
    };
    document.addEventListener('mousemove', handleDocMouseMove);
    return () => document.removeEventListener('mousemove', handleDocMouseMove);
  }, [preview]);

  const handleMouseMove = useCallback((e: React.MouseEvent<HTMLDivElement>) => {
    // 进入 pill 时展示/切换预览；离开由 document 层 mousemove 监听负责。
    const target = e.target as HTMLElement;
    const pill = target.closest('[data-pill-type]') as HTMLElement | null;
    if (!pill) return;
    const src = pill.getAttribute('data-pill-img') || '';
    if (!src) return;
    const name = pill.getAttribute('data-pill-name') || '';
    const type = pill.getAttribute('data-pill-type') as 'role' | 'scene' | 'portrait';
    const rect = pill.getBoundingClientRect();
    hoverPillRef.current = pill;
    setPreview(prev => {
      const nextX = rect.left + rect.width / 2;
      const nextY = rect.top;
      if (prev && prev.src === src && prev.x === nextX && prev.y === nextY) return prev;
      return { src, name, type, x: nextX, y: nextY };
    });
  }, []);

  const handleMouseLeave = useCallback(() => {
    hoverPillRef.current = null;
    setPreview(null);
  }, []);

  const toggleSpeakerIcons = (btn: HTMLElement, playing: boolean) => {
    const playSvg = btn.querySelector('.tts-speaker-play') as SVGElement | null;
    const stopSvg = btn.querySelector('.tts-speaker-stop') as SVGElement | null;
    if (playSvg) playSvg.style.display = playing ? 'none' : '';
    if (stopSvg) stopSvg.style.display = playing ? '' : 'none';
  };

  const stopPlayingAudio = useCallback(() => {
    const cur = playingAudioRef.current;
    if (cur) {
      cur.audio.pause();
      URL.revokeObjectURL(cur.audio.src);
      toggleSpeakerIcons(cur.btn, false);
      playingAudioRef.current = null;
    }
  }, []);

  const handleClick = useCallback((e: React.MouseEvent) => {
    const target = e.target as HTMLElement;
    const speakerBtn = target.closest('.tts-speaker-btn') as HTMLElement | null;
    if (speakerBtn) {
      e.preventDefault();
      e.stopPropagation();

      // 如果正在播放，点击停止
      const cur = playingAudioRef.current;
      if (cur && cur.btn === speakerBtn) {
        stopPlayingAudio();
        return;
      }
      // 如果有其他音频在播放，先停止
      if (cur) stopPlayingAudio();

      const speakerId = speakerBtn.getAttribute('data-tts-speaker-id') || speakerBtn.dataset.ttsSpeakerId;
      if (speakerId) {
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
            const onEnded = () => {
              URL.revokeObjectURL(objectUrl);
              toggleSpeakerIcons(speakerBtn, false);
              playingAudioRef.current = null;
            };
            audio.addEventListener('ended', onEnded);
            audio.addEventListener('error', onEnded);
            toggleSpeakerIcons(speakerBtn, true);
            playingAudioRef.current = { audio, btn: speakerBtn };
            await audio.play();
          })
          .catch((err) => {
            console.error('[TTS] Audio fetch error:', err);
            toggleSpeakerIcons(speakerBtn, false);
          });
      }
      return;
    }
  }, [stopPlayingAudio]);

  return (
    <>
      <div
        ref={containerRef}
        className={className}
        dangerouslySetInnerHTML={{ __html: html }}
        onMouseMove={handleMouseMove}
        onMouseLeave={handleMouseLeave}
        onClick={handleClick}
      />
      <HoverImagePreview preview={preview} />
    </>
  );
};
