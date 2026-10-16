import { LogIn } from 'lucide-react';
import { useAuthStore } from '@/shared/stores/authStore';

interface LoginRequiredOverlayProps {
  title?: string;
  description?: string;
}

export function LoginRequiredOverlay({
  title = '登录后查看',
  description = '请先登录账号，即可查看和管理你的项目',
}: LoginRequiredOverlayProps) {
  const { openLoginModal } = useAuthStore();

  return (
    <div className="flex-1 flex items-center justify-center min-h-[calc(100vh-200px)]">
      <div className="text-center">
        <div className="w-16 h-16 mx-auto mb-4 rounded-full bg-accent-primary/10 flex items-center justify-center">
          <LogIn size={28} className="text-accent-primary" />
        </div>
        <h3 className="text-lg font-semibold text-text-primary mb-2">{title}</h3>
        <p className="text-sm text-text-secondary mb-6 max-w-xs mx-auto">{description}</p>
        <button
          onClick={openLoginModal}
          className="px-6 py-2.5 rounded-lg bg-gradient-to-r from-accent-primary to-accent-secondary text-white text-sm font-medium hover:opacity-90 transition-opacity"
        >
          立即登录
        </button>
      </div>
    </div>
  );
}
