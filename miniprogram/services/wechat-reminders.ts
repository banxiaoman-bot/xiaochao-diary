import type { Task, WechatPlanReminder, WechatReminderConsentIssue, WechatReminderEdit } from '../types/models';
import { createId, taskSchedule } from '../utils/domain';
import { cloudClient, cloudConfigured } from './cloud';
import { repository } from './repository';
import { REMINDER_TEMPLATE_ID as templateId } from '../config/cloud';

const reminderVersions = { develop: 'developer', trial: 'trial', release: 'formal' } as const;
const busyTasks = new Set<string>();

interface RescheduledPlan {
  task: Task;
  reminderMoved: boolean;
  oldReminderSent: boolean;
}

export function wechatRemindersAvailable(): boolean {
  return Boolean(templateId && typeof wx.requestSubscribeMessage === 'function' && cloudConfigured());
}

export function wechatReminderEligible(task: Task, now = Date.now()): task is Task & { dueAt: number } {
  return task.priority === 'high' && task.status === 'pending' && (task.repeatRule ?? 'none') === 'none' &&
    Boolean(task.taskDate && typeof task.dueAt === 'number' && task.dueAt > now && !task.repeatAdvanced && !task.repeatSeriesId);
}

function requestSubscription(): Promise<'accepted' | WechatReminderConsentIssue> {
  return new Promise((resolve, reject) => {
    wx.requestSubscribeMessage({
      tmplIds: [templateId],
      success: result => {
        if (result[templateId] === 'ban' || result[templateId] === 'filter') {
          reject(new Error('微信当前无法使用待办事项提醒模板。'));
        } else if (result[templateId] === 'accept') resolve('accepted');
        else resolve('declined');
      },
      fail: result => {
        if (result.errCode === 20004) resolve('disabled');
        else reject(new Error('微信未打开授权，请在手机微信里重试。'));
      }
    });
  });
}

async function callReminder(data: WechatMiniprogram.IAnyObject) {
  const { result } = await cloudClient().callFunction({ name: 'reminderService', data }).catch(() => {
    throw new Error('暂时无法连接微信提醒，请联网后重试。');
  });
  if (typeof result === 'object' && result?.ok === true) return result;
  throw new Error(typeof result === 'object' && typeof result?.message === 'string'
    ? result.message : '微信提醒暂时不可用，请稍后重试。');
}

export async function setWechatReminder(task: Task & { dueAt: number }): Promise<WechatPlanReminder | null> {
  if (busyTasks.has(task.id)) throw new Error('这项提醒正在处理，请稍等。');
  busyTasks.add(task.id);
  try {
    let reminder = task.wechatReminder;
    if (reminder?.status === 'unknown') return reminder;
    if (!reminder || reminder.status !== 'registering' || reminder.dueAt !== task.dueAt) {
      const permission = await requestSubscription();
      const current = repository.listTasks().find(item => item.id === task.id);
      if (!current || current.version !== task.version || !wechatReminderEligible(current, 0)) {
        throw new Error('计划已变动，请在计划卡片重新设置提醒。');
      }
      if (permission !== 'accepted') {
        repository.setWechatReminderConsentIssue(task.id, permission);
        return null;
      }
      reminder = { token: createId('wechat'), previousToken: current.wechatReminder?.token, dueAt: task.dueAt, status: 'registering' };
      repository.setWechatReminder(task.id, reminder);
    }
    if (reminder.dueAt <= Date.now()) throw new Error('微信提醒时间已过，请改期重设。');
    const response = await callReminder({
      action: 'schedule', taskId: task.id, token: reminder.token, previousToken: reminder.previousToken,
      dueAt: reminder.dueAt, title: task.title,
      miniprogramState: reminderVersions[wx.getAccountInfoSync?.().miniProgram.envVersion ?? 'release']
    });
    const scheduled = response.reminder as WechatPlanReminder;
    repository.setWechatReminder(task.id, scheduled);
    return scheduled;
  } finally {
    busyTasks.delete(task.id);
  }
}

export function rescheduleWechatReminder(task: Task, edit: Omit<WechatReminderEdit, 'token'>): Promise<RescheduledPlan> | undefined {
  const reminder = task.wechatReminder;
  if (!reminder || !['queued', 'registering', 'sending'].includes(reminder.status)) return;
  if (busyTasks.has(task.id)) return Promise.reject(new Error('微信提醒正在处理，请稍等再修改计划。'));
  return moveWechatReminder(task, reminder, edit);
}

async function moveWechatReminder(task: Task, reminder: WechatPlanReminder, edit: Omit<WechatReminderEdit, 'token'>): Promise<RescheduledPlan> {
  busyTasks.add(task.id);
  try {
    let pending = reminder.pendingEdit;
    if (pending && (pending.title !== edit.title || pending.dueAt !== edit.dueAt)) {
      throw new Error('上次改期还在等待确认，请先按上次的时间保存。');
    }
    if (!pending) {
      pending = { ...edit, token: createId('wechat') };
      repository.setWechatReminder(task.id, { ...reminder, pendingEdit: pending });
    } else if (edit.note !== undefined && pending.note !== edit.note) {
      pending = { ...pending, note: edit.note };
      repository.setWechatReminder(task.id, { ...reminder, pendingEdit: pending });
    }
    const result = await callReminder({
      action: 'reschedule', taskId: task.id, token: pending.token, previousToken: reminder.token,
      registrationPreviousToken: reminder.previousToken, registering: reminder.status === 'registering',
      dueAt: pending.dueAt, title: pending.title,
      miniprogramState: reminderVersions[wx.getAccountInfoSync?.().miniProgram.envVersion ?? 'release']
    });
    if (result.expired === true) {
      repository.setWechatReminder(task.id, { ...reminder, pendingEdit: undefined });
      throw new Error('新时间已过，请重新选择时间。');
    }
    const updated = result.reminder as WechatPlanReminder | null;
    const moved = updated?.token === pending.token;
    if (!moved && updated?.status === 'sending') throw new Error('原提醒正在发送，请稍后继续改期。');
    if (!moved && updated?.status === 'queued') {
      repository.setWechatReminder(task.id, updated);
      throw new Error('云端提醒刚刚更新，请再保存一次。');
    }
    const current = repository.listTasks().find(item => item.id === task.id);
    if (!current) throw new Error('这项计划已不可用。');
    const saved = repository.saveTask({
      ...current, ...taskSchedule(pending.taskDate, pending.time), title: pending.title,
      note: pending.note ?? current.note,
      wechatReminder: updated ?? undefined
    });
    return { task: saved, reminderMoved: moved && updated.status !== 'cancelled' && updated.status !== 'failed',
      oldReminderSent: !moved && updated?.status === 'sent' };
  } finally {
    busyTasks.delete(task.id);
  }
}

export function cancelWechatReminder(task: Task): Promise<WechatPlanReminder> | undefined {
  if (busyTasks.has(task.id)) return Promise.reject(new Error('微信提醒正在处理，请稍等再修改计划。'));
  const reminder = task.wechatReminder;
  if (!reminder || (reminder.status !== 'queued' && reminder.status !== 'registering' && reminder.status !== 'sending')) return;
  busyTasks.add(task.id);
  return callReminder({
    action: 'cancel', taskId: task.id, token: reminder.token, previousToken: reminder.previousToken, dueAt: reminder.dueAt
  }).then(response => {
    const status = response.reminder as WechatPlanReminder;
    repository.setWechatReminder(task.id, status);
    if (status.status === 'queued') throw new Error('计划提醒刚刚更新，请再试一次。');
    return status;
  }).finally(() => busyTasks.delete(task.id));
}

export async function refreshWechatReminders(tasks: Task[]): Promise<boolean> {
  if (!wechatRemindersAvailable()) return false;
  const tracked = tasks.filter(task => task.wechatReminder || wechatReminderEligible(task));
  let changed = false;
  for (let start = 0; start < tracked.length; start += 50) {
    const batch = tracked.slice(start, start + 50);
    const result = await callReminder({ action: 'statuses', taskIds: batch.map(task => task.id) });
    const current = new Map(repository.listTasks().map(task => [task.id, task]));
    const previous = new Map(batch.map(task => [task.id, task.wechatReminder]));
    for (const { taskId, ...reminder } of result.reminders as (WechatPlanReminder & { taskId: string })[]) {
      const task = current.get(taskId);
      const original = previous.get(taskId);
      if (!task || busyTasks.has(taskId) || task.wechatReminder?.pendingEdit || task.wechatReminder?.token !== original?.token ||
          task.wechatReminder?.status !== original?.status ||
          (task.wechatReminder?.status === 'registering' && task.wechatReminder.token !== reminder.token)) continue;
      if (task.wechatReminder?.token === reminder.token && task.wechatReminder.status === reminder.status &&
          task.wechatReminder.dueAt === reminder.dueAt && task.wechatReminder.failureReason === reminder.failureReason) continue;
      repository.setWechatReminder(taskId, reminder);
      changed = true;
    }
  }
  return changed;
}

export function openWechatReminderSettings(): void {
  const showSettingPath = () => wx.showModal({
    title: '微信授权设置', content: '在小程序右上角点「…」，打开「设置」里的订阅消息。开启后，回计划卡片重新授权。',
    showCancel: false
  });
  if (typeof wx.openSetting !== 'function') { showSettingPath(); return; }
  wx.openSetting({
    withSubscriptions: true,
    success: result => {
      const settings = result.subscriptionsSetting;
      const disabled = settings?.mainSwitch === false || settings?.itemSettings?.[templateId] === 'reject';
      wx.showToast({ title: disabled ? '请开启微信订阅消息' : '返回计划后点「重新授权」', icon: 'none' });
    },
    fail: showSettingPath
  });
}

export function showWechatReminderError(error: unknown): void {
  wx.showModal({ title: '微信提醒', content: error instanceof Error ? error.message : '微信提醒暂时不可用。', showCancel: false });
}
