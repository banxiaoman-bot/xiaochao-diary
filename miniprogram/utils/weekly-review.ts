import type { Entry, Task, TaskStatus } from '../types/models';
import { localDate } from './domain';

interface WeekItem {
  id: string;
  title: string;
  date: string;
}

const planLabels: Record<TaskStatus, { label: string; empty: string }> = {
  completed: { label: '已完成', empty: '暂时没有已完成的计划' },
  pending: { label: '待处理', empty: '本周没有待处理的计划' },
  skipped: { label: '已跳过', empty: '本周没有跳过的计划' }
};

export function buildWeeklyReview(entries: Entry[], tasks: Task[], now = new Date()) {
  const monday = new Date(now);
  monday.setDate(monday.getDate() - ((monday.getDay() + 6) % 7));
  const sunday = new Date(monday);
  sunday.setDate(sunday.getDate() + 6);
  const start = localDate(monday);
  const end = localDate(sunday);
  const draftId = `weekly-review-${start}`;
  const insideWeek = (date: string | null) => Boolean(date && date >= start && date <= end);
  const draft = entries.find(entry => entry.id === draftId);
  const journals = entries
    .filter(entry => !entry.deletedAt && !entry.isDraft && entry.id !== draftId && insideWeek(entry.entryDate))
    .sort((a, b) => b.entryDate.localeCompare(a.entryDate) || b.createdAt - a.createdAt)
    .map(entry => ({ id: entry.id, title: entry.title?.trim() || '无标题的小日子', date: entry.entryDate }));

  const plans: Record<TaskStatus, WeekItem[]> = { completed: [], pending: [], skipped: [] };
  for (const task of tasks) {
    if (task.deletedAt || !Object.prototype.hasOwnProperty.call(plans, task.status)) continue;
    const date = task.status === 'completed' && task.completedAt && Number.isFinite(task.completedAt)
      ? localDate(new Date(task.completedAt)) : task.taskDate;
    if (!date || !insideWeek(date)) continue;
    plans[task.status].push({ id: task.id, title: task.title?.trim() || '无标题计划', date });
  }
  const groups = (Object.keys(planLabels) as TaskStatus[]).map(status => ({
    status, ...planLabels[status], items: plans[status].sort((a, b) => a.date.localeCompare(b.date))
  }));
  return { start, end, draftId, draft, journals, groups };
}

export function weeklyDraftContent(review: ReturnType<typeof buildWeeklyReview>): string {
  const heading = `${review.start} 至 ${review.end}`;
  const items = (rows: WeekItem[]) => rows.map(row => `• ${row.date.slice(5)} ${row.title.replace(/\s+/g, ' ')}`);
  const plans = review.groups.map(group => [`${group.label}（${group.items.length} 件）`, ...items(group.items)].join('\n'));
  const journals = [`本周珍藏（${review.journals.length} 篇）`, ...items(review.journals)].join('\n');
  return [heading, ...plans, journals, '这一周的感受', '下周想做的事'].join('\n\n');
}
