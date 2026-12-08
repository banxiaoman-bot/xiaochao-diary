import type { Entry, Task } from '../types/models';
import { compareTaskTime, isPendingSinglePlan, isTaskCompletedOn, localDate, localTime, tomorrowDate } from './domain';

const completedHeading = '今天完成的事';
const unfinishedHeading = '今天还没做完';
const writingHeading = '今晚想记下的事';
const supplementHeading = '补记完成的计划';
const tomorrowHeading = '明天要做的事';

function reviewPlanTitle(title: string): string {
  return title.trim().replace(/\s+/g, ' ');
}

function reviewPlan(task: Pick<Task, 'id' | 'title'>) {
  return { id: task.id, title: reviewPlanTitle(task.title) };
}

function planLines(plans: Pick<Task, 'title'>[]): string[] {
  return plans.map(plan => `• ${reviewPlanTitle(plan.title)}`);
}

export function canMoveEveningPlan(task: Task, today: string): boolean {
  return task.taskDate === today && isPendingSinglePlan(task);
}

function planRows(tasks: Task[]) {
  return tasks.sort(compareTaskTime)
    .map(task => ({
      id: task.id, title: task.title, time: task.dueAt ? localTime(task.dueAt) : task.timePeriod || '全天',
      priorityLabel: task.priority === 'high' ? '重要' : '普通'
    }));
}

export function buildEveningReview(entries: Entry[], tasks: Task[], now = new Date()) {
  const today = localDate(now);
  const tomorrow = tomorrowDate(now);
  const draftId = `evening-review-${today}`;
  const plans = tasks.filter(task => !task.deletedAt);
  const completed = plans.filter(task => isTaskCompletedOn(task, today));
  const unfinished = plans.filter(task => task.status === 'pending' && task.taskDate === today);
  const movablePlans = planRows(unfinished.filter(task => canMoveEveningPlan(task, today)));
  const tomorrowPlans = planRows(plans.filter(task => task.status === 'pending' && task.taskDate === tomorrow));
  return { today, tomorrow, draftId, draft: entries.find(entry => entry.id === draftId), completed, unfinished, movablePlans, tomorrowPlans };
}

export function eveningDraftFields(review: ReturnType<typeof buildEveningReview>) {
  const completed = [completedHeading, ...planLines(review.completed)].join('\n');
  const unfinished = review.unfinished.length ? [unfinishedHeading, ...planLines(review.unfinished)].join('\n') : '';
  return {
    content: [completed, unfinished, writingHeading].filter(Boolean).join('\n\n'),
    eveningCompletedPlans: review.completed.map(reviewPlan)
  };
}

export function eveningPlansToSupplement(draft: Entry, completed: Task[]) {
  const recorded = [...(draft.eveningCompletedPlans ?? [])];
  const ids = new Set(recorded.map(plan => plan.id));
  const titles = new Map<string, number>();
  let readingOtherPlans = false;
  for (const line of draft.content.split(/\r?\n/)) {
    const text = reviewPlanTitle(line);
    if (text === unfinishedHeading || text === tomorrowHeading) {
      readingOtherPlans = true;
      continue;
    }
    if (text === completedHeading || text === writingHeading || text === supplementHeading) {
      readingOtherPlans = false;
      continue;
    }
    if (!text || readingOtherPlans) continue;
    const title = text.replace(/^(?:[•·*-]|\d+[.、])\s+/, '');
    titles.set(title, (titles.get(title) ?? 0) + 1);
  }
  const takeTitle = (title: string) => {
    const count = titles.get(title) ?? 0;
    if (count > 0) titles.set(title, count - 1);
    return count > 0;
  };
  // Each written line can account for one plan, including on drafts saved before plan IDs were recorded.
  for (const plan of recorded) takeTitle(plan.title);
  const missing: typeof recorded = [];
  const ordered = [...completed].sort((a, b) => (a.completedAt ?? a.createdAt) - (b.completedAt ?? b.createdAt));
  for (const task of ordered) {
    if (ids.has(task.id)) continue;
    ids.add(task.id);
    const plan = reviewPlan(task);
    if (takeTitle(plan.title)) recorded.push(plan);
    else missing.push(plan);
  }
  return { recorded, missing };
}

function appendReviewSection(content: string, heading: string, lines: string[]): string {
  const paragraph = [heading, ...lines].join('\n');
  if (!content) return paragraph;
  const separator = /\r?\n\r?\n$/.test(content) ? '' : content.endsWith('\n') ? '\n' : '\n\n';
  return content + separator + paragraph;
}

export function eveningSupplementContent(content: string, plans: Pick<Task, 'title'>[]): string {
  return appendReviewSection(content, supplementHeading, planLines(plans));
}

export function eveningTomorrowContent(content: string, plans: ReturnType<typeof planRows>): string {
  const lines = plans.map(plan => `• ${reviewPlanTitle(plan.title)} · ${plan.time} · ${plan.priorityLabel}`);
  const section = /^明天要做的事[ \t]*(?=\r?$)(?:\r?\n[^\r\n]+)*/m.exec(content);
  if (!section) return appendReviewSection(content, tomorrowHeading, lines);
  const end = section.index + section[0].length;
  const newline = section[0].includes('\r\n') || content.startsWith('\r\n', end) ? '\r\n' : '\n';
  return content.slice(0, end) + newline + lines.join(newline) + content.slice(end);
}
