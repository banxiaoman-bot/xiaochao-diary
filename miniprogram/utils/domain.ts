import type { Entry, EntryTemplate, RepeatRule, Task } from '../types/models';
import { ENTRY_TEMPLATES } from '../data/templates';

export function createId(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
}

export function localDate(date = new Date()): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

export function tomorrowDate(now = new Date()): string {
  const tomorrow = new Date(now);
  tomorrow.setDate(tomorrow.getDate() + 1);
  return localDate(tomorrow);
}

export function localTime(timestamp: number): string {
  const date = new Date(timestamp);
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
}

export function nextMinuteToday(now: Date): string {
  const next = new Date((Math.floor(now.getTime() / 60000) + 1) * 60000);
  return localDate(next) === localDate(now) ? localTime(next.getTime()) : '';
}

export function taskSchedule(taskDate: string, time: string, timePeriod = ''): Pick<Task, 'taskDate' | 'dueAt' | 'timePeriod' | 'remindAt' | 'reminderStatus'> {
  const dueAt = taskDate && time ? new Date(`${taskDate}T${time}:00`).getTime() : null;
  return {
    taskDate: taskDate || null,
    timePeriod: taskDate && !time ? timePeriod : '',
    dueAt,
    remindAt: dueAt ? dueAt - 15 * 60 * 1000 : null,
    reminderStatus: dueAt ? 'pending-authorization' : 'unset'
  };
}

function addMonthsClamped(year: number, monthIndex: number, day: number, offset: number): Date {
  const total = year * 12 + monthIndex + offset;
  const targetYear = Math.floor(total / 12);
  const targetMonth = total % 12;
  const lastDay = new Date(targetYear, targetMonth + 1, 0).getDate();
  return new Date(targetYear, targetMonth, Math.min(day, lastDay), 12);
}

export function nextRepeatDate(dateText: string, rule: RepeatRule, earliestDate = dateText): string | null {
  if (rule === 'none') return null;
  const [year, month, day] = dateText.split('-').map(Number);
  const date = new Date(year, month - 1, day, 12);
  if (localDate(date) !== dateText) return null;
  if (rule === 'monthly') {
    const [ey, em, ed] = earliestDate.split('-').map(Number);
    if (localDate(new Date(ey, em - 1, ed, 12)) !== earliestDate) return null;
    const months = earliestDate > dateText ? Math.max(1, (ey - year) * 12 + (em - month)) : 1;
    let next = addMonthsClamped(year, month - 1, day, months);
    if (localDate(next) < earliestDate) next = addMonthsClamped(year, month - 1, day, months + 1);
    return localDate(next);
  }
  const interval = rule === 'weekly' ? 7 : 1;
  // Date-only ISO strings compare calendar days independently of daylight saving time.
  const elapsedDays = (Date.parse(earliestDate) - Date.parse(dateText)) / 86400000;
  if (!Number.isFinite(elapsedDays)) return null;
  const periods = Math.max(1, Math.ceil(elapsedDays / interval));
  date.setDate(date.getDate() + periods * interval);
  return localDate(date);
}

export function taskSeriesKey(task: Pick<Task, 'id' | 'repeatSeriesId'>): string {
  return task.repeatSeriesId || task.id;
}

export function isOverdue(task: Pick<Task, 'taskDate' | 'dueAt' | 'status'>, now = new Date()): boolean {
  if (task.status !== 'pending') return false;
  if (task.dueAt) return task.dueAt < now.getTime();
  return Boolean(task.taskDate && task.taskDate < localDate(now));
}

export function isTaskCompletedOn(task: Pick<Task, 'status' | 'taskDate' | 'completedAt'>, day: string): boolean {
  return task.status === 'completed' && (task.completedAt ? localDate(new Date(task.completedAt)) : task.taskDate) === day;
}

export function compareTaskTime(a: Pick<Task, 'dueAt' | 'createdAt'>, b: Pick<Task, 'dueAt' | 'createdAt'>): number {
  return (a.dueAt ?? Infinity) - (b.dueAt ?? Infinity) || a.createdAt - b.createdAt;
}

function isSinglePlan(task: Task): boolean {
  return !task.deletedAt && (task.repeatRule ?? 'none') === 'none' && !task.repeatAdvanced;
}

export function isPendingSinglePlan(task: Task): boolean {
  return task.status === 'pending' && isSinglePlan(task);
}

export function isSkippedSinglePlan(task: Task): boolean {
  return task.status === 'skipped' && isSinglePlan(task);
}

export function isOverdueSinglePlan(task: Task, now = new Date()): boolean {
  return isPendingSinglePlan(task) && isOverdue(task, now);
}

export function canSkipOccurrence(task: Task, now = new Date()): boolean {
  return (task.repeatRule ?? 'none') !== 'none' && isOverdue(task, now);
}

export function canReadEntry(entry: Pick<Entry, 'userId' | 'visibility' | 'sharedWith' | 'deletedAt'>, userId: string): boolean {
  if (entry.deletedAt) return entry.userId === userId;
  return entry.userId === userId || (entry.visibility === 'shared' && entry.sharedWith.includes(userId));
}

export function applyTemplate(content: string, template: EntryTemplate): string {
  const prompts = template.prompts.map(prompt => `${prompt}\n`).join('\n');
  if (!content.trim()) return prompts;
  const knownPrompts = new Set(ENTRY_TEMPLATES.flatMap(item => item.prompts));
  const meaningfulContent = content.split('\n').filter(line => !knownPrompts.has(line.trim())).join('\n').trim();
  return meaningfulContent ? `${meaningfulContent}\n\n${prompts}` : prompts;
}

export function purgeExpired<T extends { deletedAt: number | null }>(items: T[], now = Date.now()): T[] {
  return items.filter(item => !item.deletedAt || now - item.deletedAt < 30 * 24 * 60 * 60 * 1000);
}
