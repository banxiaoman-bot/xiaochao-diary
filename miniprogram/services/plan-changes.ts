import type { Task } from '../types/models';
import { taskSchedule } from '../utils/domain';
import { showCalendarChange, taskCalendarEntry } from './phone-calendar';
import { repository } from './repository';
import { cancelWechatReminder, rescheduleWechatReminder, wechatReminderEligible } from './wechat-reminders';

type PlanEdit = Pick<Task, 'title' | 'priority' | 'repeatRule'> & { taskDate: string; time: string; note?: string };

interface SavedPlan {
  task: Task;
  scheduleChanged: boolean;
  stoppedRepeat: boolean;
  reminderNotice: string;
}

export function savePlan(edit: PlanEdit, existing?: Task): SavedPlan | Promise<SavedPlan> {
  const { title, note, taskDate, time, priority, repeatRule } = edit;
  const schedule = taskSchedule(taskDate, time, existing?.timePeriod);
  if (time && !Number.isFinite(schedule.dueAt)) throw new Error('请选择有效的计划日期和时间。');
  const prepared = { ...schedule, title, priority, repeatRule, ...(note === undefined ? {} : { note }) };
  if (!existing) return { task: repository.saveTask(prepared), scheduleChanged: false, stoppedRepeat: false, reminderNotice: '' };

  const candidate = { ...existing, ...prepared };
  const dueChanged = existing.dueAt !== candidate.dueAt;
  const scheduleChanged = dueChanged || existing.taskDate !== candidate.taskDate ||
    existing.title.trim() !== title.trim() || (existing.repeatRule ?? 'none') !== repeatRule;
  const stoppedRepeat = !existing.repeatAdvanced && (existing.repeatRule ?? 'none') !== 'none' && repeatRule === 'none';
  const pendingEdit = existing.wechatReminder?.pendingEdit;
  const eligible = wechatReminderEligible(candidate, pendingEdit ? 0 : Date.now());
  const rescheduling = eligible && (dueChanged || pendingEdit)
    ? rescheduleWechatReminder(existing, { title, note, taskDate, time, dueAt: candidate.dueAt }) : undefined;
  if (pendingEdit && !rescheduling) throw new Error('上次改期还在等待确认，请先按上次的时间保存。');

  let reminderNotice = '';
  if (eligible && dueChanged) {
    if (existing.wechatReminder?.status === 'sent') reminderNotice = '原微信提醒已发送，新时间可重新授权。';
    if (existing.wechatReminder?.status === 'failed' || existing.wechatReminderConsentIssue) {
      reminderNotice = '已改期，可重新授权微信提醒。';
    }
  }
  if (rescheduling) {
    return rescheduling.then(result => ({ task: result.task, scheduleChanged, stoppedRepeat,
      reminderNotice: result.reminderMoved ? '微信提醒已更新到新时间。'
        : result.oldReminderSent ? '原微信提醒已发送，新时间可重新授权。' : reminderNotice }));
  }

  const cancellation = scheduleChanged || existing.priority !== priority ? cancelWechatReminder(existing) : undefined;
  if (cancellation) {
    return cancellation.then(reminder => {
      const latest = repository.listTasks().find(task => task.id === existing.id);
      if (!latest) throw new Error('这项计划已不可用。');
      return { task: repository.saveTask({ ...latest, ...prepared }), scheduleChanged, stoppedRepeat,
        reminderNotice: reminder.status === 'cancelled' ? '原微信提醒已取消。' : reminderNotice };
    });
  }
  return { task: repository.saveTask({ ...existing, ...prepared }), scheduleChanged, stoppedRepeat, reminderNotice };
}

export function showPlanChangeFeedback(saved: SavedPlan, successTitle?: string): void {
  const { task, scheduleChanged, stoppedRepeat, reminderNotice } = saved;
  const removedSeries = stoppedRepeat && Boolean(taskCalendarEntry(task)?.repeatInterval);
  const title = stoppedRepeat ? '已停止重复' : successTitle;
  const calendarHint = '删除原日程后，可在「提醒」里点「管理日历」确认并重新添加。';
  if (scheduleChanged && showCalendarChange(task, title ?? '计划已更新', removedSeries ? '删除' : '更新',
    [calendarHint, reminderNotice].filter(Boolean).join('\n'))) return;
  wx.showToast({ title: reminderNotice || title || '计划已保存', icon: 'none' });
}
