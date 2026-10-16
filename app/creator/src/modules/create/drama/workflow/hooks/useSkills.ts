import { useState, useEffect } from 'react';
import { getSkillsApi } from '../api/scriptApi';
import { message } from '../../../../../shared/utils/message';

export interface SkillItem {
  id: string;
  name: string;
  icon: string;
  description: string;
}

export function useSkills() {
  const [skills, setSkills] = useState<SkillItem[]>([]);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    const fetchSkills = async () => {
      setLoading(true);
      try {
        const res = await getSkillsApi();
        if (res.success && res.data) {
          setSkills(res.data.items || []);
        }
      } catch (e) {
        console.error('获取AI技能失败:', e);
        message.error('获取AI技能失败');
      } finally {
        setLoading(false);
      }
    };

    fetchSkills();
  }, []);

  return { skills, loading };
}