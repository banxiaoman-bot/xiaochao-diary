import type { Task } from '../types/models';
import { localDate, localTime, taskSeriesKey } from '../utils/domain';

export interface CalendarEntry {
  title: string;
  dueAt: number;
  alarmOffset?: number;
  repeatInterval?: 'day' | 'week';
  status: 'pending' | 'added';
}

type CalendarPlan = Pick<Task, 'id' | 'repeatSeriesId' | 'title' | 'taskDate' | 'dueAt' |
  'status' | 'repeatAdvanced' | 'repeatRule' | 'repeatEndAt'>;
type CalendarIdentity = Pick<CalendarPlan, 'id' | 'repeatSeriesId'>;

const KEY_PREFIX = 'xiaochao.phone-calendar.v1.';
export const CALENDAR_LEAD_MINUTES = 15;
const adding = new Set<string>();
const recent = new Map<string, CalendarEntry>();

function readEntry(id: string): CalendarEntry | undefined {
  return recent.get(id) ?? (wx.getStorageSync(KEY_PREFIX + id) || undefined);
}

export function taskCalendarEntry(task: CalendarIdentity): CalendarEntry | undefined {
  try {
    return readEntry(taskSeriesKey(task));
  } catch {
    return undefined;
  }
}

export function canAddToCalendar<T extends CalendarPlan>(task: T): task is T & { dueAt: number } {
  const rule = task.repeatRule ?? 'none';
  return task.status === 'pending' && !task.repeatAdvanced &&
    (rule === 'none' || rule === 'daily' || rule === 'weekly') &&
    Boolean(task.taskDate) && task.dueAt !== null && Number.isFinite(task.dueAt) && task.dueAt > Date.now() &&
    (rule === 'none' || !task.repeatEndAt || task.dueAt <= task.repeatEndAt);
}

function markAdded(id: string, entry: CalendarEntry): void {
  const added: CalendarEntry = { ...entry, status: 'added' };
  try {
    wx.setStorageSync(KEY_PREFIX + id, added);
    recent.delete(id);
  } catch {
    // The pending marker still prevents a duplicate after a restart.
    recent.set(id, added);
  }
}

export async function addToPhoneCalendar(task: CalendarPlan, leadMinutes = CALENDAR_LEAD_MINUTES): Promise<{ alarmOffset: number } | undefined> {
  if (!canAddToCalendar(task)) throw new Error('请选择有未来日期和时间的单次、每天或每周计划。');
  const repeatInterval = task.repeatRule === 'daily' ? 'day' : task.repeatRule === 'weekly' ? 'week' : undefined;
  const api = repeatInterval ? 'addPhoneRepeatCalendar' : 'addPhoneCalendar';
  if (typeof wx[api] !== 'function' || !wx.canIUse(api)) {
    throw new Error('请用手机微信打开小抄日记，再添加到日历。');
  }
  const id = taskSeriesKey(task);
  if (adding.has(id)) return;

  const startTime = Math.floor(task.dueAt / 1000);
  const lead = leadMinutes * 60;
  const alarmOffset = startTime - lead > Math.floor(Date.now() / 1000) ? lead : 0;
  const entry: CalendarEntry = {
    title: task.title.trim(), dueAt: task.dueAt, alarmOffset, status: 'pending',
    ...(repeatInterval ? { repeatInterval } : {})
  };
  try {
    if (readEntry(id)) return;
    wx.setStorageSync(KEY_PREFIX + id, entry);
  } catch {
    throw new Error('暂时无法保存日历状态，请稍后重试。');
  }

  adding.add(id);
  try {
    await new Promise<void>((resolve, reject) => {
      const options = {
        title: entry.title, startTime, alarm: true, alarmOffset,
        success: () => resolve(),
        fail: reject
      };
      if (repeatInterval) {
        const repeatEndTime = task.repeatEndAt ? Math.floor(task.repeatEndAt / 1000) : undefined;
        wx.addPhoneRepeatCalendar({ ...options, repeatInterval, ...(repeatEndTime ? { repeatEndTime } : {}) });
      } else {
        wx.addPhoneCalendar(options);
      }
    });
    markAdded(id, entry);
    return { alarmOffset };
  } catch (error) {
    try {
      wx.removeStorageSync(KEY_PREFIX + id);
    } catch {
      // Keep the pending marker so the user can check the calendar before retrying.
    }
    const message = (error as { errMsg?: string })?.errMsg || '';
    if (/cancel/i.test(message)) throw new Error('已取消添加。');
    if (/auth|deny|denied|permission|privacy/i.test(message)) {
      throw new Error('请检查微信和手机的日历权限，然后重试。');
    }
    if (/not support|unavailable/i.test(message)) {
      throw new Error('当前设备无法添加日历，请用手机微信重试。');
    }
    throw new Error('添加日历失败，请稍后重试。');
  } finally {
    adding.delete(id);
  }
}

export function calendarEventLabel(entry: CalendarEntry): string {
  const date = `${localDate(new Date(entry.dueAt))} ${localTime(entry.dueAt)}`;
  const repeat = entry.repeatInterval === 'day' ? '每天' : entry.repeatInterval === 'week' ? '每周' : '';
  return `「${entry.title}」（${date}${repeat ? `起，${repeat}重复` : ''}）`;
}

export function resolveCalendarEntry(task: CalendarIdentity, expected: CalendarEntry, found: boolean): void {
  const id = taskSeriesKey(task);
  if (adding.has(id)) return;
  const entry = readEntry(id);
  if (!entry || entry.status !== expected.status || entry.dueAt !== expected.dueAt ||
      entry.title !== expected.title || entry.repeatInterval !== expected.repeatInterval) return;
  if (found) {
    markAdded(id, entry);
  } else {
    wx.removeStorageSync(KEY_PREFIX + id);
    recent.delete(id);
  }
}

export function calendarChangeMessage(task: Task, action: string): string {
  const entry = taskCalendarEntry(task);
  if (!entry || task.repeatAdvanced || (task.status === 'skipped' && (task.repeatRule ?? 'none') !== 'none')) return '';
  const event = calendarEventLabel(entry);
  const kind = entry.repeatInterval ? '原重复系列' : '原事件';
  return entry.status === 'added'
    ? `请到手机日历${action}${kind} ${event}。`
    : `请查看手机日历，若已有${kind} ${event}，请在日历里${action}。`;
}

export function showCalendarChange(task: Task, title: string, action: string, followUp = ''): boolean {
  const content = calendarChangeMessage(task, action);
  if (!content) return false;
  wx.showModal({ title, content: followUp ? `${content}\n${followUp}` : content, showCancel: false });
  return true;
}

export function showCalendarCompletion(task: Task): boolean {
  if (taskCalendarEntry(task)?.repeatInterval && task.repeatRule !== 'none') return false;
  return showCalendarChange(task, '计划已完成', '关闭提醒或删除');
}
