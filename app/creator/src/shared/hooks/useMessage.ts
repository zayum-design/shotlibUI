import { App } from 'antd';

/**
 * 使用支持动态主题的 message 实例
 * 替代 antd message 静态函数，避免 "Static function can not consume context" 警告
 *
 * 用法：
 *   const message = useMessage();
 *   message.success('操作成功');
 */
export function useMessage() {
  const { message } = App.useApp();
  return message;
}
