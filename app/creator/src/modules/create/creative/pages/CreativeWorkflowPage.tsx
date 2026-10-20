/**
 * 创意短视频工作流页（薄封装）
 *
 * 复用 drama 的 WorkflowPage，仅通过可选 props 覆盖：
 * - stepsOverride：step1 标题/描述改为创意输入（其余 4 步与 drama 一致）
 * - stepZeroComponent：step1 面板替换为 CreativeIdeaInput
 *
 * 零干扰原则：drama 路由不传任何 prop，WorkflowPage 默认路径逐字节不变；
 * 本文件不复制 WorkflowPage 的任何逻辑，后续 drama 工作流页修复自动惠及创意页。
 */
import { Lightbulb, Film, Layers, Clapperboard, Combine } from 'lucide-react';
import { WorkflowPage } from '@/modules/create/drama/workflow/pages/WorkflowPage';
import { CreativeIdeaInput } from '../workflow/components/steps/CreativeIdeaInput';

/** 创意工作流步骤条：仅 step1 与 drama 不同（创意输入），step2-5 复用 drama 定义 */
const creativeSteps = [
  {
    id: 0,
    title: '创意输入',
    description: '选择短视频类型并生成创意脚本',
    icon: Lightbulb,
  },
  {
    id: 1,
    title: '剧本编辑',
    description: '查看与编辑生成的剧本',
    icon: Film,
  },
  {
    id: 2,
    title: '剧本分解',
    description: '解析角色、场景与故事背景',
    icon: Layers,
  },
  {
    id: 3,
    title: '片段生成',
    description: '生成片段视频提示词',
    icon: Clapperboard,
  },
  {
    id: 4,
    title: '视频合成',
    description: '合并片段视频为完整短片',
    icon: Combine,
  },
];

export function CreativeWorkflowPage() {
  return (
    <WorkflowPage
      stepsOverride={creativeSteps}
      stepZeroComponent={CreativeIdeaInput}
    />
  );
}
