import { useState, useEffect } from 'react';
import { getAgentTypesApi } from '../api/scriptApi';
import { message } from '../../../../../shared/utils/message';

export interface HotScriptItem {
  title: string;
  content: string;
  clicks: number;
}

export interface SubStyleItem {
  id: string;
  name: string;
  description: string;
  promptHint: string;
  hotScripts?: HotScriptItem[];
}

export interface ArtStyleItem {
  id: string;
  name: string;
  promptHint: string;
}

export interface AgentTypeItem {
  id: string;
  name: string;
  icon: string;
  description: string;
  promptHint: string;
  subStyles?: SubStyleItem[];
  artStyles?: ArtStyleItem[];
}

export function useAgentTypes() {
  const [agentTypes, setAgentTypes] = useState<AgentTypeItem[]>([]);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    const fetchAgentTypes = async () => {
      setLoading(true);
      try {
        const res = await getAgentTypesApi();
        if (res.success && res.data) {
          setAgentTypes(res.data.items || []);
        }
      } catch (e) {
        console.error('获取电影风格失败:', e);
        message.error('获取电影风格失败');
      } finally {
        setLoading(false);
      }
    };

    fetchAgentTypes();
  }, []);

  return { agentTypes, loading };
}