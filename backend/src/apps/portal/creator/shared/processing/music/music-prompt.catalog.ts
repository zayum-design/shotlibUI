/**
 * 短剧音乐提示词类型目录（单一事实源）
 *
 * 为什么放在后端：
 * - 「短剧需要哪几类配乐」是**业务口径**，与生成链路（提示词模板 / LLM 调用）同源，
 *   拆成前后端两份目录迟早漂移（前端多一个类型、后端没生成，或反之）。
 * - 前端通过 `GET /api/creator/music/prompt-types` 拿这份目录渲染输入框，
 *   不在前端硬编码类型列表。
 */

export interface MusicPromptType {
  /** 类型 id（稳定标识；LLM 输出按此对齐，缺失时按顺序兜底） */
  id: string;
  /** 中文名（前端展示） */
  name: string;
  /** 使用场景（前端副标题，说明这一类配乐用在哪） */
  usage: string;
  /** 写法指引（喂给 LLM 的类型专属要求） */
  guidance: string;
  /**
   * 兜底提示词（LLM 漏掉该类型时使用）
   * 目的：保证「每类都有提示词」这个契约不被模型偶发漏项打破；
   * 兜底文案是通用可用的配乐描述，用户可在前端输入框里改写。
   */
  fallback: string;
  /**
   * MiniMax Music 3 兜底提示词（结构化 caption）
   *
   * 为什么必须单独一份：MiniMax 的 caption 是**结构化元信息**
   * （Global Metadata / Mood / Instruments / Vocals / Production 五维标签），
   * 而上面的 fallback 是 ACE-Step 系的「一句话流 tags」——
   * 拿它兜底 MiniMax 会在提交时被五维校验拦死 → **整批配乐失败**。
   *
   * 写法遵循《MINIMAX_MUSIC_PROMPTS.md》官方规范：
   * - 五维标签齐全且顺序不变；全英文
   * - Instruments 必含**低音支撑层**（低 double bass / low cello / low frame drum /
   *   bowed low strings pad）——只写中频乐器会让人声喧宾夺主
   * - Vocals 写 `none, instrumental`；Production 里二次压制人声
   */
  fallbackMiniMax: string;
  /**
   * 中国古代题材兜底提示词（只含中国传统乐器）
   * 中国古代题材一律禁用西方乐器：模型产出被清洗后仍有残留、或模型漏项时用它兜底。
   */
  fallbackAncient: string;
}

/**
 * 类型目录（顺序即前端展示顺序，也是 LLM 输出对齐顺序）
 *
 * 覆盖短剧从「开场铺垫 → 冲突升级 → 情绪高点 → 收尾落幕」的主要配乐场景。
 */
export const MUSIC_PROMPT_TYPES: MusicPromptType[] = [
  {
    id: 'opening',
    name: '开场铺陈',
    usage: '第一集开场 / 场景建立 / 交代世界观与人物处境',
    guidance:
      '建立剧集基调的入场配乐：留出呼吸感，不要过早高潮；突出环境感与人物处境；音乐出现时要能托住画面但不抢戏。',
    fallback:
      'minimal cinematic score, soft sustained strings, slow 70 BPM, calm and expectant, warm analog, wide hall reverb',
    /** MiniMax Music 3 兜底（结构化五维 caption） */
    fallbackMiniMax:
      'Global Metadata: cinematic underscore, instrumental background cue under dialogue, no vocals. ' +
      '70 BPM, C minor, natural minor. ' +
      'Mood: calm and expectant, low-key, instrumental underscore under dialogue, leaving room for dialogue, no vocal melody. ' +
      'Instruments: sustained string pad, soft felt piano, low double bass, light vibraphone. ' +
      'Vocals: none, instrumental. ' +
      'Production: dry close mix, narrow hall tone, no wide reverb, subdued dynamic, no vocals, no humming, no vocalise, no choir, no spoken word.',
    /** 中国古代题材兜底提示词（只含中国传统乐器） */
    fallbackAncient:
      'guzheng and bamboo flute, pentatonic melody, slow free-tempo rubato, contemplative and expectant, aged wood timbre, open courtyard echo',
  },
  {
    id: 'suspense',
    name: '悬念紧张',
    usage: '悬念铺垫 / 危险逼近 / 身份信息差揭晓前的紧张感',
    guidance:
      '制造悬而未决的紧张感：节奏克制但持续推进，避免大开大合；突出心跳般的低频与不协和音程。',
    fallback:
      'dark ambient drone, heartbeat percussion, restrained 80 BPM, tense and expectant, gritty low-end, cavernous reverb',
    /** MiniMax Music 3 兜底（结构化五维 caption） */
    fallbackMiniMax:
      'Global Metadata: cinematic underscore, instrumental background cue under dialogue, no vocals. ' +
      '78 BPM, D minor, natural minor with unsettled second. ' +
      'Mood: tense and restrained, sparse and cold, instrumental underscore under dialogue, leaving room for dialogue, no vocal melody. ' +
      'Instruments: low cello pedal tones, bowed low strings pad, low frame drum pulse, muted piano harmonics. ' +
      'Vocals: none, instrumental. ' +
      'Production: dry narrow room tone, close-mic, minimal reverb, subdued dynamic, no vocals, no humming, no vocalise, no choir, no spoken word.',
    /** 中国古代题材兜底提示词（只含中国传统乐器） */
    fallbackAncient:
      'xiao and sparse guzheng harmonics, pentatonic drone with dissonant intervals, slow creeping pulse, uneasy and unresolved, cold bamboo timbre, stone chamber echo',
  },
  {
    id: 'conflict',
    name: '冲突对抗',
    usage: '正面争执 / 对峙 / 情绪失控升级段落',
    guidance:
      '承载对抗与压迫感：能量随冲突升级，鼓点与低频有推动力；保持「还没到爆发点」的紧绷。',
    fallback:
      'percussive strings, low brass hits, driving 110 BPM, confrontational and escalating, gritty, tight hall',
    /** MiniMax Music 3 兜底（结构化五维 caption） */
    fallbackMiniMax:
      'Global Metadata: cinematic underscore, instrumental background cue under dialogue, no vocals. ' +
      '108 BPM, F minor, natural minor. ' +
      'Mood: confrontational and driving, restrained tension that keeps building, instrumental underscore under dialogue, leaving room for dialogue, no vocal melody. ' +
      'Instruments: low frame drum pattern, pizzicato low strings, low double bass ostinato, brass swells. ' +
      'Vocals: none, instrumental. ' +
      'Production: dry close mix with tight low end, narrow hall tone, controlled dynamic, no vocals, no humming, no vocalise, no choir, no spoken word.',
    /** 中国古代题材兜底提示词（只含中国传统乐器） */
    fallbackAncient:
      'suona and pipa tremolo, pentatonic with dissonant clusters, driving accelerating frame drum pattern, mounting pressure, piercing reed timbre, tight courtyard echo',
  },
  {
    id: 'emotion',
    name: '情感抒发',
    usage: '情感高点 / 心动瞬间 / 离别告别',
    guidance:
      '服务情绪表达：旋律要有记忆点，主乐器突出；音量克制，把空间留给台词与表演。',
    fallback:
      'solo piano with soft strings, slow 65 BPM, tender and heartfelt, breathy, close-mic, gentle hall reverb',
    /** MiniMax Music 3 兜底（结构化五维 caption） */
    fallbackMiniMax:
      'Global Metadata: cinematic underscore, instrumental background cue under dialogue, no vocals. ' +
      '64 BPM, A minor, natural minor. ' +
      'Mood: tender and heartfelt, restrained and intimate, instrumental underscore under dialogue, leaving room for dialogue, no vocal melody. ' +
      'Instruments: solo felt piano, sustained cello, low double bass pedal, warm string pad. ' +
      'Vocals: none, instrumental. ' +
      'Production: close-mic dry mix, narrow room tone, gentle decay, subdued dynamic, no vocals, no humming, no vocalise, no choir, no spoken word.',
    /** 中国古代题材兜底提示词（只含中国传统乐器） */
    fallbackAncient:
      'solo erhu with soft guzheng accompaniment, pentatonic major with gentle seventh, slow free-tempo rubato, tender and restrained longing, warm bowed tone, intimate wooden chamber',
  },
  {
    id: 'triumph',
    name: '爽感逆袭',
    usage: '打脸 / 翻盘 / 胜利时刻 / 反杀桥段',
    guidance:
      '爽点专用：节奏鲜明、律动强、情绪昂扬上扬；要有「赢下来」的确定感，避免阴郁。',
    fallback:
      'orchestral brass and taiko drums, driving 120 BPM, triumphant and uplifting, bright, wide cinematic reverb',
    /** MiniMax Music 3 兜底（结构化五维 caption） */
    fallbackMiniMax:
      'Global Metadata: cinematic underscore, instrumental background cue under dialogue, no vocals. ' +
      '118 BPM, G major, major. ' +
      'Mood: triumphant and uplifting, bright and driving, instrumental underscore under dialogue, leaving room for dialogue, no vocal melody. ' +
      'Instruments: brass ensemble, low frame drum pattern, low double bass, bright string octaves. ' +
      'Vocals: none, instrumental. ' +
      'Production: wide but controlled hall mix, clear low end, bright dynamic lift, no vocals, no humming, no vocalise, no choir, no spoken word.',
    /** 中国古代题材兜底提示词（只含中国传统乐器） */
    fallbackAncient:
      'pipa and yangqin ensemble, bright pentatonic with confident turns, lively steady folk pulse, triumphant and rising, bright plucked timbre, open courtyard echo',
  },
  {
    id: 'melancholy',
    name: '低落悲伤',
    usage: '失落 / 诀别 / 创伤回忆 / 孤独时刻',
    guidance:
      '承载失落与哀而不伤：速度慢、力度弱、以留白与单件乐器为主；不要煽情过度，避免哭腔化旋律。',
    fallback:
      'solo piano and cello, very slow 55 BPM, mournful and restrained, muted, dry close-mic',
    /** MiniMax Music 3 兜底（结构化五维 caption） */
    fallbackMiniMax:
      'Global Metadata: cinematic underscore, instrumental background cue under dialogue, no vocals. ' +
      '54 BPM, E minor, natural minor. ' +
      'Mood: mournful and restrained, quiet and dignified, instrumental underscore under dialogue, leaving room for dialogue, no vocal melody. ' +
      'Instruments: solo felt piano, low cello pedal tones, bowed low strings pad, sparse low double bass. ' +
      'Vocals: none, instrumental. ' +
      'Production: dry close mix, narrow room tone, minimal reverb, very subdued dynamic, no vocals, no humming, no vocalise, no choir, no spoken word.',
    /** 中国古代题材兜底提示词（只含中国传统乐器） */
    fallbackAncient:
      'lone guqin with faint xiao, sparse pentatonic minor with unresolved suspended tones, very slow free-tempo, quietly grieving but dignified, dark aged silk timbre, distant temple echo',
  },
  {
    id: 'warm',
    name: '温情日常',
    usage: '亲情 / 陪伴 / 烟火气日常 / 治愈段落',
    guidance:
      '温暖轻盈的日常感：明亮和声、简单律动、轻柔质感；避免宏大编曲与紧张感。',
    fallback:
      'acoustic guitar and soft piano, gentle 85 BPM, warm and tender, clean fingerpicked, intimate room',
    /** MiniMax Music 3 兜底（结构化五维 caption） */
    fallbackMiniMax:
      'Global Metadata: cinematic underscore, instrumental background cue under dialogue, no vocals. ' +
      '84 BPM, C major, major. ' +
      'Mood: warm and tender, light and everyday, instrumental underscore under dialogue, leaving room for dialogue, no vocal melody. ' +
      'Instruments: fingerpicked acoustic guitar, soft piano, low double bass, gentle cello. ' +
      'Vocals: none, instrumental. ' +
      'Production: intimate close mix, small wooden room tone, soft and clean, no vocals, no humming, no vocalise, no choir, no spoken word.',
    /** 中国古代题材兜底提示词（只含中国传统乐器） */
    fallbackAncient:
      'guzheng and bamboo flute, gentle pentatonic major, light steady folk pulse, warm and everyday, mellow plucked timbre, intimate wooden room',
  },
  {
    id: 'reveal',
    name: '身世揭晓',
    usage: '反转 / 真相浮出 / 关键秘密被揭开',
    guidance:
      '服务于「揭晓瞬间」：前段留白、关键点有明确的听觉动作（重音/停顿/音色切换）；避免全程铺满。',
    fallback:
      'dark ambient build with single piano motif, slow 75 BPM, haunting and expectant, glassy, cavernous reverb',
    /** MiniMax Music 3 兜底（结构化五维 caption） */
    fallbackMiniMax:
      'Global Metadata: cinematic underscore, instrumental background cue under dialogue, no vocals. ' +
      '74 BPM, B minor, natural minor. ' +
      'Mood: haunting and expectant, slowly building, instrumental underscore under dialogue, leaving room for dialogue, no vocal melody. ' +
      'Instruments: high string harmonics, sparse piano harmonics, low cello pedal tones, bowed low strings pad. ' +
      'Vocals: none, instrumental. ' +
      'Production: dry narrow room tone, close-mic, restrained dynamic with a late swell, no vocals, no humming, no vocalise, no choir, no spoken word.',
    /** 中国古代题材兜底提示词（只含中国传统乐器） */
    fallbackAncient:
      'suspended sheng with sudden erhu entry, shifting pentatonic toward chromatic tension, free rubato into sudden drum pattern, haunting revelation, hollow bamboo timbre, temple hall echo',
  },
  {
    id: 'ending',
    name: '结尾收束',
    usage: '全集结尾 / 落幕 / 余韵与留白',
    guidance:
      '收尾配乐：情绪落地、有终止感，允许留白与尾音延展；不要戛然而止，也不要再制造新悬念。',
    fallback:
      'sustained strings and piano decay, slow 60 BPM, resolved and bittersweet, muted warm analog, wide hall reverb',
    /** MiniMax Music 3 兜底（结构化五维 caption） */
    fallbackMiniMax:
      'Global Metadata: cinematic underscore, instrumental background cue under dialogue, no vocals. ' +
      '60 BPM, F major, major. ' +
      'Mood: resolved and bittersweet, quiet and settling, instrumental underscore under dialogue, leaving room for dialogue, no vocal melody. ' +
      'Instruments: sustained string pad, soft piano decay, low double bass, muted cello. ' +
      'Vocals: none, instrumental. ' +
      'Production: dry close mix with long soft decay, narrow hall tone, fading dynamic, no vocals, no humming, no vocalise, no choir, no spoken word.',
    /** 中国古代题材兜底提示词（只含中国传统乐器） */
    fallbackAncient:
      'solo guzheng with distant xiao, pentatonic resolving to open fifth, slow free-tempo settling decay, quiet acceptance and lingering ache, faded wooden timbre, long courtyard echo',
  },
];

/** 按 id 查类型（未知 id 返回 undefined） */
export function findMusicPromptType(
  id: string,
): MusicPromptType | undefined {
  return MUSIC_PROMPT_TYPES.find((t) => t.id === id);
}
