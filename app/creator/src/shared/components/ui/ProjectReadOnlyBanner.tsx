/**
 * 项目只读横幅：Skill 独占编辑期间在 PC web / pilot 页头提示。
 */
import { Alert } from "antd";
import { useProjectEditLockStore } from "@/shared/stores/projectEditLockStore";

export function ProjectReadOnlyBanner() {
  const locked = useProjectEditLockStore((s) => s.locked);
  const message = useProjectEditLockStore((s) => s.message);
  if (!locked) return null;
  return (
    <Alert
      type="warning"
      showIcon
      banner
      message={message || "项目正在由 Skill 创作中，当前为只读"}
      style={{ marginBottom: 12 }}
    />
  );
}
