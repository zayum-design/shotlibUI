/**
 * 带「小眼睛」的密码输入框
 *
 * 不用 antd 的 Input.Password 默认眼睛：它是 @ant-design/icons 的灰色 EyeOutlined
 * （token colorIcon，暗色主题下太淡），且与本项目全站 lucide 图标风格不一致。
 * 这里自绘 lucide 眼睛 + 明确的 hover 态 + aria-label。
 */
import React, { useState } from 'react';
import { Input } from 'antd';
import type { InputProps } from 'antd';
import { Eye, EyeOff } from 'lucide-react';

export type PasswordInputProps = Omit<InputProps, 'type' | 'suffix'>;

export const PasswordInput: React.FC<PasswordInputProps> = (props) => {
  const [visible, setVisible] = useState(false);

  return (
    <Input
      {...props}
      type={visible ? 'text' : 'password'}
      suffix={
        <button
          type="button"
          onClick={() => setVisible((v) => !v)}
          className="flex items-center justify-center border-0 bg-transparent p-0 text-text-secondary hover:text-text-primary transition-colors cursor-pointer"
          aria-label={visible ? '隐藏密码' : '显示密码'}
          title={visible ? '隐藏密码' : '显示密码'}
        >
          {visible ? <EyeOff size={16} /> : <Eye size={16} />}
        </button>
      }
    />
  );
};

export default PasswordInput;
