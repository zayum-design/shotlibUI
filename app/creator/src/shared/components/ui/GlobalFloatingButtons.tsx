import { Terminal, Loader2, Eye, AlignLeft, AlignRight, ListTodo } from 'lucide-react';
import { Switch } from 'antd';
import { useEffect, useRef, useState } from 'react';
import { motion, useMotionValue, animate } from 'framer-motion';
import { LogPanel } from './LogPanel';
import { UserTaskPanel } from './UserTaskPanel';
import { useLogStore } from '../../stores/logStore';
import { useTaskQueueStore } from '../../stores/taskQueueStore';
import { useApiPreviewStore } from '../../stores/apiPreviewStore';
import { usePanelPositionStore } from '../../stores/panelPositionStore';
import { useAuthStore } from '../../stores/authStore';

const STORAGE_KEY = 'shotlib_api_preview_enabled';

const IS_DEV = import.meta.env.DEV;

/**
 * 可拖动任务悬浮球（桌面端与手机端均显示）。
 * 松手后自动吸附到较近的屏幕左右边缘并嵌入一半（自动隐藏），hover 恢复；
 * 点击（未拖动）打开任务面板——拖动与点击由 framer-motion 手势自动区分。
 */
function TaskFab({
  activeCount,
  totalCount,
  onOpen,
}: {
  activeCount: number;
  totalCount: number;
  onOpen: () => void;
}) {
  const containerRef = useRef<HTMLDivElement>(null);
  const ballRef = useRef<HTMLDivElement>(null);
  const x = useMotionValue(0);
  const y = useMotionValue(0);
  // 已吸边隐藏态（降低透明度，hover 恢复）；初始完整显示
  const [docked, setDocked] = useState(false);

  const handleDragEnd = () => {
    const el = ballRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const { innerWidth: W, innerHeight: H } = window;
    // 吸附到较近的一侧：嵌入边缘一半宽度（自动隐藏）；垂直方向 clamp 回视口内
    const goRight = rect.left + rect.width / 2 > W / 2;
    const targetLeft = goRight ? W - rect.width / 2 : -rect.width / 2;
    const targetTop = Math.min(Math.max(rect.top, 8), H - rect.height - 8);
    setDocked(true);
    animate(x, x.get() + (targetLeft - rect.left), {
      type: 'spring',
      stiffness: 500,
      damping: 40,
    });
    animate(y, y.get() + (targetTop - rect.top), {
      type: 'spring',
      stiffness: 500,
      damping: 40,
    });
  };

  return (
    <div
      ref={containerRef}
      className="fixed inset-0 z-[10001] pointer-events-none"
    >
      <motion.div
        ref={ballRef}
        style={{ x, y }}
        drag
        dragConstraints={containerRef}
        dragElastic={0.15}
        dragMomentum={false}
        onDragStart={() => setDocked(false)}
        onDragEnd={handleDragEnd}
        whileDrag={{ scale: 1.06 }}
        className="pointer-events-auto absolute right-6 bottom-6 cursor-grab active:cursor-grabbing select-none touch-none"
      >
        <motion.button
          type="button"
          onTap={onOpen}
          className={`flex items-center gap-2 px-3 py-2 rounded-full shadow-lg hover:shadow-xl transition-all ${
            docked ? 'opacity-60 hover:opacity-100' : 'opacity-100'
          } ${
            activeCount > 0
              ? 'bg-gradient-to-r from-orange-500 to-red-500 text-white animate-pulse'
              : totalCount > 0
                ? 'bg-accent-primary text-white'
                : 'bg-bg-secondary/95 border border-border text-text-primary backdrop-blur-sm'
          }`}
        >
          {activeCount > 0 ? (
            <Loader2 size={14} className="animate-spin" />
          ) : (
            <ListTodo size={14} />
          )}
          <span className="text-xs font-medium">任务({totalCount})</span>
        </motion.button>
      </motion.div>
    </div>
  );
}

export function GlobalFloatingButtons() {
  const { logs, setLogPanelOpen } = useLogStore();
  const { tasks, setTaskPanelOpen } = useTaskQueueStore();
  const { apiPreviewEnabled, setApiPreviewEnabled } = useApiPreviewStore();
  const { position, setPosition } = usePanelPositionStore();
  const member = useAuthStore((s) => s.member);
  const isAuthenticated = useAuthStore((s) => s.isAuthenticated);

  const isAdminUser = member?.id === 1;
  const showDevTools = IS_DEV || isAdminUser;

  useEffect(() => {
    if (!showDevTools) {
      if (apiPreviewEnabled) setApiPreviewEnabled(false);
      try { localStorage.removeItem(STORAGE_KEY); } catch { /* ignore */ }
      return;
    }
    try {
      const stored = localStorage.getItem(STORAGE_KEY);
      if (stored !== null) {
        const enabled = stored === 'true';
        if (enabled !== apiPreviewEnabled) {
          setApiPreviewEnabled(enabled);
        }
      }
    } catch {
      // ignore
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [showDevTools]);

  const activeCount = tasks.filter(
    (t) => t.status === 'pending' || t.status === 'running' || t.status === 'polling'
  ).length;
  const totalCount = tasks.length;

  const isLeft = position === 'left';
  const boxPositionClass = isLeft ? 'left-6' : 'right-6';

  // 任务按钮（可拖动悬浮球，松手吸边自动隐藏；点击打开任务面板）
  const taskButton = (
    <TaskFab
      activeCount={activeCount}
      totalCount={totalCount}
      onOpen={() => useTaskQueueStore.getState().setUserTaskPanelOpen(true)}
    />
  );

  // 开发工具 box（仅开发者/管理员可见；手机端隐藏，避免遮挡手机预览左下角）
  const devToolsBox = showDevTools ? (
    <div className={`fixed bottom-20 ${boxPositionClass} z-[9998] pointer-events-none max-md:hidden`}>
      <div className="pointer-events-auto">
        <div className="flex items-center gap-1 pl-1 pr-3 py-1.5 rounded-full bg-bg-secondary/95 border border-border shadow-lg backdrop-blur-sm">
          <button
            onClick={() => setPosition('left')}
            className={`flex items-center justify-center w-7 h-7 rounded-full transition-all ${
              isLeft
                ? 'bg-accent-primary text-white'
                : 'text-text-muted hover:text-text-primary hover:bg-bg-tertiary/50'
            }`}
            title="固定在左下角"
          >
            <AlignLeft size={14} />
          </button>

          <div className="w-px h-4 bg-border" />

          <button
            onClick={() => { setLogPanelOpen(true); setTaskPanelOpen(false); }}
            className="flex items-center gap-1.5 px-2 py-1.5 rounded-full hover:bg-bg-tertiary/50 transition-all"
          >
            <Terminal size={15} className="text-accent-primary" />
            <span className="text-xs font-medium text-text-primary">日志</span>
            {logs.length > 0 && (
              <span className="min-w-[18px] h-[18px] px-1 rounded-full bg-accent-primary text-white text-[10px] font-bold flex items-center justify-center">
                {logs.length > 99 ? '99+' : logs.length}
              </span>
            )}
          </button>

          <div className="w-px h-4 bg-border" />

          <div className="flex items-center gap-1.5 px-2">
            <Eye size={14} className={apiPreviewEnabled ? 'text-accent-primary' : 'text-text-muted'} />
            <span className="text-[11px] text-text-muted">预览</span>
            <Switch
              size="small"
              checked={apiPreviewEnabled}
              onChange={(checked) => setApiPreviewEnabled(checked)}
            />
          </div>

          <div className="w-px h-4 bg-border" />

          <button
            onClick={() => setPosition('right')}
            className={`flex items-center justify-center w-7 h-7 rounded-full transition-all ${
              !isLeft
                ? 'bg-accent-primary text-white'
                : 'text-text-muted hover:text-text-primary hover:bg-bg-tertiary/50'
            }`}
            title="固定在右下角"
          >
            <AlignRight size={14} />
          </button>
        </div>
      </div>
    </div>
  ) : null;

  return (
    <>
      {isAuthenticated && taskButton}
      {devToolsBox}
      {isAuthenticated && <UserTaskPanel />}
      {showDevTools && <LogPanel placement={position} />}
    </>
  );
}
