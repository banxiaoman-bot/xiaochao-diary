import type { EntryTemplate } from '../types/models';

export const ENTRY_TEMPLATES: EntryTemplate[] = [
  {
    id: 'daily',
    name: '今日小记',
    description: '把普通的一天，轻轻收好',
    icon: '☀️',
    prompts: ['今天发生了什么？', '有什么值得记住的小事？', '此刻的心情是……']
  },
  {
    id: 'work',
    name: '工作复盘',
    description: '理清收获，也安排明天',
    icon: '🌿',
    prompts: ['今天完成了什么？', '遇到了什么问题？', '明天准备做什么？']
  },
  {
    id: 'three-things',
    name: '三件小事',
    description: '记录今天的小小成就',
    icon: '✨',
    prompts: ['第一件小事：', '第二件小事：', '第三件小事：', '想对自己说一句：']
  }
];
