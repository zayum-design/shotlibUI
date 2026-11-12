import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Modal, Input, Alert, Button } from 'antd';
import {
  prefixTextToTemplate,
  repairSubjectPrefix,
  sanitizePrefixText,
  type PrefixNumberMap,
  type RawRefBinding,
  type SubjectEntry,
} from '../utils/subjectManifest';

interface SubjectPrefixEditModalProps {
  open: boolean;
  title?: string;
  /** 打开时的文本（用户可见形态，含 [图N]/[音频N]） */
  text: string;
  /** 打开那一刻的「编号 → 稳定 key」映射（保存时把 [图N] 换成 {{ref:key}} 用） */
  numMap: PrefixNumberMap;
  /** 主体清单（护栏 B 结构自愈用） */
  subjects: SubjectEntry[];
  /** 当前参考媒体绑定（护栏 B 定位占位符用） */
  bindings: RawRefBinding[];
  /** 打开时聚焦到第几行（点某一行的编辑按钮时定位到该主体那行） */
  focusLine?: number;
  onCancel: () => void;
  /** 保存：回传占位符模板 + 本次自动修复/剔除的提示 */
  onSave: (template: string, notices: string[]) => void;
}

/**
 * 前置提示词编辑弹窗
 *
 * 用户看到/编辑的是**成品形态**（含 `[图4]` 这类图号），保存时系统做三件事：
 * 1. 护栏 C：剔除花括号段落（H3 会把 `{…}` 当台词抽走并逐字校验）；
 * 2. 把 `[图N]` 换成内部占位符 `{{ref:key}}`（快照外的裸编号直接剔除，避免误导模型）；
 * 3. 护栏 B：结构自愈（补回被改坏的行首 / 面部·装束语义锚点）。
 *
 * 自动修复项在编辑过程中**实时预告**（不静默改用户的文本）。
 */
export const SubjectPrefixEditModal: React.FC<SubjectPrefixEditModalProps> = ({
  open,
  title = '编辑前置提示词',
  text,
  numMap,
  subjects,
  bindings,
  focusLine,
  onCancel,
  onSave,
}) => {
  const [value, setValue] = useState(text);
  const textAreaRef = useRef<any>(null);
  // 打开那一刻的文本用 ref 固定：编辑期间若 store 更新导致 manifest 重算，
  // text prop 会变 —— 若跟着重置 textarea，用户正在编辑的内容会被静默清空。
  const openTextRef = useRef(text);
  openTextRef.current = text;

  useEffect(() => {
    if (open) setValue(openTextRef.current);
  }, [open]);

  // 打开时把光标定位到目标行(点某一行的编辑按钮 → 定位到该主体那行)
  useEffect(() => {
    if (!open || focusLine === undefined || !textAreaRef.current?.resizableTextArea?.textArea) return;
    const ta = textAreaRef.current.resizableTextArea.textArea as HTMLTextAreaElement;
    const lines = (openTextRef.current || '').split('\n');
    let offset = 0;
    for (let i = 0; i < Math.min(focusLine, lines.length); i++) offset += lines[i].length + 1;
    const end = offset + (lines[focusLine]?.length || 0);
    requestAnimationFrame(() => {
      try {
        ta.focus();
        ta.setSelectionRange(offset, end);
      } catch {
        /* 选区定位失败不影响编辑 */
      }
    });
  }, [open, focusLine]);

  /** 实时预告：保存时会被自动处理的内容 */
  const preview = useMemo(() => {
    const notices: string[] = [];
    const sanitized = sanitizePrefixText(value || '');
    if (sanitized.droppedBraces > 0) {
      notices.push(`将剔除 ${sanitized.droppedBraces} 处花括号内容（后端 H3 会把 {…} 当台词抽走）`);
    }
    const converted = prefixTextToTemplate(sanitized.text, numMap);
    if (converted.droppedNumbers.length > 0) {
      notices.push(
        `将剔除 ${converted.droppedNumbers.length} 处无法识别的参考图编号（${converted.droppedNumbers.join('、')}）`,
      );
    }
    const repaired = repairSubjectPrefix(converted.template, subjects, bindings);
    if (repaired.repairs.length > 0) {
      notices.push(...repaired.repairs);
    }
    return { notices, template: repaired.text };
  }, [value, numMap, subjects, bindings]);

  const handleSave = () => {
    onSave(preview.template, preview.notices);
  };

  return (
    <Modal
      title={title}
      open={open}
      onOk={handleSave}
      onCancel={onCancel}
      okText="保存"
      cancelText="取消"
      width={760}
      destroyOnHidden
    >
      <div className="py-3 space-y-3">
        <div className="text-xs text-text-muted">
          这段提示词在分镜正文之前提交，负责声明<b className="text-text-secondary">用到的角色 / 场景 / 道具</b>
          及其参考图绑定；各分镜正文里只出现主体名称。
          <br />
          参考图编号由系统维护 —— 资产变动后编号会自动重排，你改文字不会错位。
        </div>

        <Input.TextArea
          ref={textAreaRef}
          value={value}
          onChange={(e) => setValue(e.target.value)}
          autoSize={{ minRows: 10, maxRows: 22 }}
          className="bg-bg-tertiary border-border font-mono text-xs"
          placeholder="- 角色（女）：…"
        />

        {preview.notices.length > 0 && (
          <Alert
            type="warning"
            showIcon
            message="保存时会自动处理以下内容"
            description={
              <ul className="list-disc pl-4 space-y-0.5">
                {preview.notices.map((n, i) => (
                  <li key={i} className="text-xs">{n}</li>
                ))}
              </ul>
            }
          />
        )}

        <div className="flex items-center justify-between">
          <span className="text-[11px] text-text-muted">
            提示：改动「面部/装束」附近的措辞可能影响后端对参考图的识别，系统会在保存时自动补回语义锚点。
          </span>
          <Button size="small" type="text" onClick={onCancel}>
            取消
          </Button>
        </div>
      </div>
    </Modal>
  );
};

export default SubjectPrefixEditModal;
