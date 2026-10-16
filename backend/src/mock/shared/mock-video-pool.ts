/**
 * Mock 视频样本池
 *
 * 从某次真实工作流快照中提取的生成视频地址，供所有 mock 场景
 * 在"任务完成"时随机返回一个。
 *
 * 共享方：
 * - mock/volcengine/video-mock.module.ts（短剧视频生成 mock 拦截器）
 * - apps/portal/creator/modules/mv2（MV2 模块视频生成 mock）
 *
 * 新增 mock 场景请复用本常量，避免在多处硬编码同一份地址清单。
 */
export const MOCK_VIDEO_POOL: readonly string[] = [
  'https://files-shotlib.oss-cn-beijing.aliyuncs.com/uploads/ai-assets/unknown/unknown/unknown/video/ai_1782263756396_2b78ed.mp4',
  'https://files-shotlib.oss-cn-beijing.aliyuncs.com/uploads/ai-assets/unknown/unknown/unknown/video/ai_1782266482603_cc0497.mp4',
  'https://files-shotlib.oss-cn-beijing.aliyuncs.com/uploads/ai-assets/unknown/unknown/unknown/video/ai_1782269837631_3ad315.mp4',
  'https://files-shotlib.oss-cn-beijing.aliyuncs.com/uploads/ai-assets/unknown/unknown/unknown/video/ai_1782273739728_7b7355.mp4',
  'https://files-shotlib.oss-cn-beijing.aliyuncs.com/uploads/ai-assets/unknown/unknown/unknown/video/ai_1782302046664_08178e.mp4',
  'https://files-shotlib.oss-cn-beijing.aliyuncs.com/uploads/ai-assets/unknown/unknown/unknown/video/ai_1782344798635_95d4d4.mp4',
  'https://files-shotlib.oss-cn-beijing.aliyuncs.com/uploads/ai-assets/unknown/unknown/unknown/video/ai_1782346510220_c7ea89.mp4',
  'https://files-shotlib.oss-cn-beijing.aliyuncs.com/uploads/ai-assets/unknown/unknown/unknown/video/ai_1782347074192_503d49.mp4',
  'https://files-shotlib.oss-cn-beijing.aliyuncs.com/uploads/ai-assets/unknown/unknown/unknown/video/ai_1782347438842_f96436.mp4',
  'https://files-shotlib.oss-cn-beijing.aliyuncs.com/uploads/ai-assets/unknown/unknown/unknown/video/ai_1782348060603_c42113.mp4',
];

/** 从样本池中随机取一个视频地址 */
export function pickRandomMockVideoUrl(): string {
  return MOCK_VIDEO_POOL[Math.floor(Math.random() * MOCK_VIDEO_POOL.length)];
}
