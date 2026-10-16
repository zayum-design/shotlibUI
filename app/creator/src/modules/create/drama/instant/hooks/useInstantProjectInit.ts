import { useEffect, useRef } from 'react';

export function useInstantProjectInit({
  projectId,
  setCurrentProject,
  initProjectStore,
}: {
  projectId: string | undefined;
  setCurrentProject: (id: string) => void;
  initProjectStore: () => Promise<void>;
}) {
  const projectInitRef = useRef(false);

  useEffect(() => {
    if (projectInitRef.current) return;
    projectInitRef.current = true;

    const sync = async () => {
      await initProjectStore();
      if (projectId) {
        setCurrentProject(projectId);
      }
    };
    sync();
  }, [projectId, setCurrentProject, initProjectStore]);
}
