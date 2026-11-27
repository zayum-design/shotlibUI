/**
 * 项目创作锁 API（Skill 独占编辑期间网页/pilot 只读）
 */
import { apiRequest } from "../config/api";

export interface ProjectEditLockStatus {
  locked: boolean;
  expiresAt: number | null;
}

export const projectEditLockApi = {
  getStatus(projectId: string) {
    return apiRequest<{
      success: boolean;
      data: ProjectEditLockStatus;
    }>(`/api/creator/projects/${projectId}/edit-lock`);
  },
};
