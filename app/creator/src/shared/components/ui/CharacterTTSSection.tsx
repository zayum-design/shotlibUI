import React, { useRef } from 'react';
import { Select, Spin, Tag } from 'antd';
import { Music, Upload, Volume2 } from 'lucide-react';
import type { Character } from '@/shared/types';
import { message } from '../../utils/message';

interface TTSVoice {
  speaker_id: string;
  name: string;
  category: string;
  gender: 'female' | 'male' | string;
}

interface CharacterTTSSectionProps {
  character: Character;
  ttsVoices: TTSVoice[];
  isLoadingTTSVoices: boolean;
  isLoadingTTSPreview: boolean;
  ttsPreviewUrl: string;
  setTtsPreviewUrl: (v: string) => void;
  onTTSSpeakerChange: (id: string | undefined) => void;
  onVoiceSpeakerEnter: (speakerId: string) => void;
  onVoiceSpeakerLeave: () => void;
  /** 上传本地音色文件（入项目资产库后设为角色音色） */
  isUploadingVoice?: boolean;
  onUploadVoiceFile?: (file: File) => void;
  /** 清除自定义音色（上传/资产库拖入的音色） */
  onClearCustomVoice?: () => void;
}

/**
 * 角色 TTS 音色区域：音频播放器 + 音色选择 + 本地上传音色 + 项目音色库
 */
export const CharacterTTSSection: React.FC<CharacterTTSSectionProps> = ({
  character,
  ttsVoices,
  isLoadingTTSVoices,
  isLoadingTTSPreview,
  ttsPreviewUrl,
  setTtsPreviewUrl,
  onTTSSpeakerChange,
  onVoiceSpeakerEnter,
  onVoiceSpeakerLeave,
  isUploadingVoice,
  onUploadVoiceFile,
  onClearCustomVoice,
}) => {
  const voiceFileInputRef = useRef<HTMLInputElement>(null);

  // 自定义音色（上传/资产库拖入）优先于 TTS 预览展示
  const customVoiceUrl = character.voiceUrl || '';

  // 读取音频时长（元数据），失败时 reject
  const readAudioDuration = (file: File): Promise<number> =>
    new Promise((resolve, reject) => {
      const url = URL.createObjectURL(file);
      const audio = new Audio();
      audio.preload = 'metadata';
      audio.onloadedmetadata = () => {
        URL.revokeObjectURL(url);
        resolve(audio.duration);
      };
      audio.onerror = () => {
        URL.revokeObjectURL(url);
        reject(new Error('音频解析失败'));
      };
      audio.src = url;
    });

  // 上传前校验：视频模型（seedance）参考音频约束 —— MP3/WAV、2-15 秒、≤15MB
  const handleVoiceFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;

    const isSupportedFormat =
      /mpeg|mp3|wav|x-wav|wave/.test(file.type) || /\.(mp3|wav)$/i.test(file.name);
    if (!isSupportedFormat) {
      message.error('音色文件仅支持 MP3 / WAV 格式');
      return;
    }
    if (file.size > 15 * 1024 * 1024) {
      message.error('音色文件大小不能超过 15MB');
      return;
    }
    try {
      const duration = await readAudioDuration(file);
      if (!Number.isFinite(duration) || duration < 2 || duration > 15) {
        message.error(
          `音色时长需在 2-15 秒之间（当前 ${Number.isFinite(duration) ? `${duration.toFixed(1)} 秒` : '无法读取'}）`,
        );
        return;
      }
    } catch {
      message.error('音频文件解析失败，请更换文件');
      return;
    }
    onUploadVoiceFile?.(file);
  };

  return (
    <div className="mt-3">
      {/* 音频播放器 */}
      <div className="relative">
        <div className="h-9 rounded-lg bg-bg-tertiary overflow-hidden relative border border-border mx-auto flex items-center justify-center">
          {isLoadingTTSPreview ? (
            <div className="absolute inset-0 flex flex-col items-center justify-center bg-bg-tertiary">
              <Spin size="default" />
              <span className="mt-2 text-xs text-text-secondary">生成预览音频...</span>
            </div>
          ) : customVoiceUrl ? (
            <audio
              src={customVoiceUrl}
              controls
              className="w-full px-2"
              preload="auto"
              key={customVoiceUrl}
              onError={() => {
                message.error('音色音频加载失败，请重试');
              }}
            />
          ) : ttsPreviewUrl ? (
            <audio
              src={ttsPreviewUrl}
              controls
              className="w-full px-2"
              preload="auto"
              key={ttsPreviewUrl}
              onError={() => {
                message.error('预览音频加载失败，请重试');
                setTtsPreviewUrl('');
              }}
            />
          ) : (
            <div className="flex items-center justify-center gap-2 text-text-muted">
              <Music size={18} className="opacity-50" />
              <span className="text-xs">请选择音色</span>
            </div>
          )}
        </div>
      </div>

      {/* 音色选择 + 本地上传 */}
      <div className="mt-2.5">
        <div className="flex items-center gap-2">
          <span className="text-xs text-text-muted whitespace-nowrap">音色:</span>
          {customVoiceUrl && (
            <Tag closable color="blue" className="text-xs px-1.5 py-0 mr-0" onClose={(e) => { e.preventDefault(); onClearCustomVoice?.(); }}>
              自定义音色
            </Tag>
          )}
          <Select
            value={character.ttsSpeakerId || undefined}
            onChange={onTTSSpeakerChange}
            placeholder={isLoadingTTSVoices ? '加载中...' : '选择音色'}
            loading={isLoadingTTSVoices}
            allowClear
            options={(() => {
              // 使用剧本分解大模型明确返回的 gender 字段过滤音色，禁止从 description 正则硬编码提取
              const charGender = character.gender;
              const genderFilter: 'female' | 'male' | null =
                charGender === '女' ? 'female' : charGender === '男' ? 'male' : null;

              let voices = ttsVoices;
              if (genderFilter) {
                voices = voices.filter((v) => v.gender === genderFilter);
              }

              // 按 category 分组
              const groups = new Map<string, { value: string; label: React.ReactNode }[]>();
              for (const v of voices) {
                const list = groups.get(v.category) || [];
                list.push({
                  value: v.speaker_id,
                  label: (
                    <span className="inline-flex items-center justify-between w-full">
                      <span>{v.name}</span>
                      <span
                        className="inline-flex items-center text-text-muted hover:text-accent-primary cursor-pointer ml-2"
                        onMouseEnter={(e) => { e.stopPropagation(); onVoiceSpeakerEnter(v.speaker_id); }}
                        onMouseLeave={(e) => { e.stopPropagation(); onVoiceSpeakerLeave(); }}
                      >
                        <Volume2 size={14} />
                      </span>
                    </span>
                  ),
                });
                groups.set(v.category, list);
              }
              return Array.from(groups.entries()).map(([category, items]) => ({
                label: category,
                title: category,
                options: items,
              }));
            })()}
            size="small"
            popupMatchSelectWidth={false}
            className="flex-1"
          />
          {onUploadVoiceFile && (
            <>
              <input
                ref={voiceFileInputRef}
                type="file"
                accept=".mp3,.wav,audio/mpeg,audio/wav,audio/x-wav"
                className="hidden"
                onChange={handleVoiceFileChange}
              />
              <button
                type="button"
                title="上传本地音色文件（MP3/WAV，2-15 秒，入项目资产库）"
                disabled={isUploadingVoice}
                onClick={() => voiceFileInputRef.current?.click()}
                className="flex-shrink-0 w-7 h-7 rounded-md bg-bg-tertiary border border-border text-text-muted hover:text-accent-primary hover:border-accent-primary flex items-center justify-center transition-colors disabled:opacity-50"
              >
                {isUploadingVoice ? <Spin size="small" /> : <Upload size={14} />}
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  );
};
