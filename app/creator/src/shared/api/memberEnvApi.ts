/**
 * 会员个人配置 API(SaaS 模式)
 *
 * 后端:MemberEnvController(GET/PUT /api/creator/member-env/settings)
 * 两个接口都带 redactLog——values 是会员自己的密钥,不进前端日志面板。
 */
import { apiRequest } from "../config/api";

/** 配置键元信息(后端 member-env.keys.ts 下发,与后端白名单同源) */
export interface MemberEnvKeyMeta {
  key: string;
  label: string;
  group: string;
  type: "text" | "url" | "enum";
  options?: string[];
  description?: string;
}

export interface MemberEnvSettingsData {
  saasMode: boolean;
  keys: MemberEnvKeyMeta[];
  values: Record<string, string>;
}

export interface MemberEnvSettingsResponse {
  success: boolean;
  data?: MemberEnvSettingsData;
  message?: string;
}

export const memberEnvApi = {
  /** 读当前会员的个人配置 + 白名单元信息 */
  getSettings() {
    return apiRequest<MemberEnvSettingsResponse>(
      "/api/creator/member-env/settings",
      { redactLog: true },
    );
  },

  /** 保存当前会员的个人配置(全量替换;空串 = 删除该项覆盖) */
  saveSettings(values: Record<string, string>) {
    return apiRequest<{
      success: boolean;
      data?: { values: Record<string, string> };
      message?: string;
    }>("/api/creator/member-env/settings", {
      method: "PUT",
      body: { values },
      redactLog: true,
    });
  },
};
