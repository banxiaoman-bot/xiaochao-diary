import { diaryPage } from '../../behaviors/diary-page';
import { showCalendarChange, showCalendarCompletion, taskCalendarEntry } from '../../services/phone-calendar';
import { savePlan, showPlanChangeFeedback } from '../../services/plan-changes';
import { repository } from '../../services/repository';
import { cancelWechatReminder, refreshWechatReminders, showWechatReminderError } from '../../services/wechat-reminders';
import type { Entry, Task } from '../../types/models';
import {
  canSkipOccurrence, compareTaskTime, isOverdue, isOverdueSinglePlan, isTaskCompletedOn,
  localDate, localTime, nextMinuteToday, taskSchedule
} from '../../utils/domain';

type TaskEvent = WechatMiniprogram.CustomEvent<{}, {}, { id: string; confirmTime?: boolean }>;
type TodayMoveTime = { id: string; date: string; time: string; earliest: string };
type PlanGroup = { id: 'today' | 'overdue' | 'completed'; title: string; tasks: ReturnType<typeof planRow>[] };

function clockTime(timestamp: number): string {
  const date = new Date(timestamp);
  return `${date.getHours()}:${String(date.getMinutes()).padStart(2, '0')}`;
}

function planRow(task: Task, today: string, now: Date) {
  const completed = task.status === 'completed';
  const day = task.taskDate === today ? '今天' : (task.taskDate || '无日期');
  const time = task.dueAt ? clockTime(task.dueAt) : task.timePeriod;
  let displayDate = time ? `${day} ${time}` : day;
  if (completed) displayDate = task.completedAt ? `${clockTime(task.completedAt)} 已完成` : '已完成';
  if ((task.repeatRule ?? 'none') !== 'none') displayDate += ' · 重复';
  const reminders: string[] = [];
  if (!completed && task.dueAt && task.dueAt > now.getTime()) {
    if (taskCalendarEntry(task)?.status === 'added') reminders.push('日历提醒');
    if (task.wechatReminder?.status === 'queued') reminders.push('微信提醒');
  }
  const reminderLabel = reminders.join(' · ');
  return {
    id: task.id, title: task.title, priority: task.priority, completed, displayDate, reminderLabel,
    canSkip: canSkipOccurrence(task, now), canMoveToToday: isOverdueSinglePlan(task, now)
  };
}

Page({
  ...diaryPage,
  data: {
    ...diaryPage.data,
    dateText: '', greeting: '', nickname: '', avatarUrl: '', progressMessage: '', done: 0, totalPlans: 0, progress: 0,
    planGroups: [] as PlanGroup[], completedExpanded: false,
    movingTaskId: '', skippingTaskId: '', todayMoveTime: null as TodayMoveTime | null,
    latestEntry: null as (Entry & { visibilityLabel: string; displayTitle: string }) | null
  },
  onShow() {
    this.syncTabBar();
    const tasks = this.refresh();
    void refreshWechatReminders(tasks).catch(() => {});
  },
  refresh() {
    const now = new Date();
    const today = localDate(now);
    const hour = now.getHours();
    const pending: Task[] = [];
    const overdue: Task[] = [];
    const completed: Task[] = [];
    for (const task of repository.listTasks()) {
      if (isOverdue(task, now)) overdue.push(task);
      else if (task.status === 'pending' && task.taskDate === today) pending.push(task);
      else if (isTaskCompletedOn(task, today)) completed.push(task);
    }
    pending.sort((a, b) => Number(b.priority === 'high') - Number(a.priority === 'high') || compareTaskTime(a, b));
    const toRow = (task: Task) => planRow(task, today, now);
    const planGroups: PlanGroup[] = [
      { id: 'today', title: '今天要做', tasks: pending.map(toRow) },
      { id: 'overdue', title: '已逾期', tasks: overdue.map(toRow) },
      { id: 'completed', title: '已完成', tasks: completed.map(toRow) }
    ];
    const done = completed.length;
    const totalPlans = pending.length + overdue.length + done;
    const entry = repository.listEntries().find(item => !item.isDraft && item.entryDate === today);
    const nickname = repository.getNickname();
    this.setData({
      dateText: `${now.getMonth() + 1}月${now.getDate()}日 · 星期${'日一二三四五六'[now.getDay()]}`,
      greeting: hour < 11 ? '早上好' : hour < 13 ? '中午好' : hour < 18 ? '下午好' : '晚上好',
      nickname,
      avatarUrl: repository.getAvatar(),
      planGroups, done, totalPlans,
      progress: totalPlans ? Math.round(done / totalPlans * 100) : 0,
      progressMessage: done && done === totalPlans
        ? '今天的小计划全部完成，真棒！'
        : done ? `已经完成 ${done} 件小事啦，继续加油 ☀️` : '认真完成的小事，都值得被记住。',
      latestEntry: entry ? {
        ...entry, displayTitle: entry.title || '无标题的小日子',
        visibilityLabel: entry.textShareState === 'active' ? '已分享' : '仅自己'
      } : null
    });
    return [...pending, ...overdue, ...completed];
  },
  toggleCompletedPlans() { this.setData({ completedExpanded: !this.data.completedExpanded }); },
  addTask() { wx.navigateTo({ url: '/pages/plans/index?edit=new' }); },
  addTomorrowTask() { wx.navigateTo({ url: '/pages/plans/index?edit=tomorrow' }); },
  openEveningReview() { wx.navigateTo({ url: '/pages/evening-review/index' }); },
  changeTodayMoveTime(event: WechatMiniprogram.CustomEvent<{ value: string }, {}, { id: string }>) {
    const selection = this.data.todayMoveTime;
    if (!selection || selection.id !== event.currentTarget.dataset.id) return;
    this.setData({ todayMoveTime: { ...selection, time: event.detail.value } });
  },
  cancelTodayMove() { this.setData({ todayMoveTime: null }); },
  async moveTaskToToday(event: TaskEvent) {
    if (this.data.movingTaskId || this.data.skippingTaskId) return;
    const { id, confirmTime } = event.currentTarget.dataset;
    const now = new Date();
    const today = localDate(now);
    const selection = this.data.todayMoveTime;
    if (confirmTime && selection?.id !== id) return;
    if (confirmTime && selection?.date !== today) {
      this.cancelTodayMove();
      this.refresh();
      wx.showToast({ title: '日期已变，请重新选择', icon: 'none' });
      return;
    }
    try {
      const task = repository.listTasks().find(item => item.id === id);
      if (!task || !isOverdueSinglePlan(task, now)) {
        this.cancelTodayMove();
        this.refresh();
        return;
      }

      const pending = task.wechatReminder?.pendingEdit;
      if (pending && (pending.taskDate !== today || pending.title !== task.title)) {
        this.cancelTodayMove();
        this.openTask(event);
        return;
      }
      const chosenTime = confirmTime ? selection?.time : undefined;
      const time = pending?.time ?? chosenTime ?? (task.dueAt ? localTime(task.dueAt) : '');
      const { dueAt } = taskSchedule(today, time);
      if (!pending && (task.dueAt || confirmTime) && !(dueAt && dueAt > now.getTime())) {
        const earliest = nextMinuteToday(now);
        if (!earliest) {
          this.cancelTodayMove();
          wx.showToast({ title: '今天已没有可选时间', icon: 'none' });
          return;
        }
        this.setData({ todayMoveTime: { id, date: today, time: earliest, earliest } });
        if (confirmTime) wx.showToast({ title: '请选择今天稍后的时间', icon: 'none' });
        return;
      }

      this.setData({ movingTaskId: id, todayMoveTime: null });
      const saved = await savePlan({ title: task.title, taskDate: today, time, priority: task.priority, repeatRule: 'none' }, task);
      showPlanChangeFeedback(saved, '已改到今天');
    } catch (error) {
      wx.showModal({ title: '暂时无法改到今天', content: error instanceof Error ? error.message : '请稍后重试。', showCancel: false });
    } finally {
      if (this.data.movingTaskId) {
        this.setData({ movingTaskId: '' });
        this.refresh();
      }
    }
  },
  skipTask(event: WechatMiniprogram.CustomEvent<{}, {}, { id: string }>) {
    try {
      if (!repository.skipTaskOccurrence(event.currentTarget.dataset.id)) return;
    } catch {
      wx.showToast({ title: '计划保存失败，请重试', icon: 'none' });
      return;
    }
    this.refresh();
    wx.showToast({ title: '已跳过本次', icon: 'none' });
  },
  async skipSinglePlan(event: TaskEvent) {
    if (this.data.skippingTaskId || this.data.movingTaskId) return;
    const { id } = event.currentTarget.dataset;
    const original = repository.listTasks().find(task => task.id === id);
    if (!original || !isOverdueSinglePlan(original)) return;

    this.setData({ skippingTaskId: id });
    try {
      const confirmed = await new Promise<boolean>((resolve, reject) => wx.showModal({
        title: '跳过这条计划？',
        content: `「${original.title}」将移到「已跳过」，原记录会保留。`,
        confirmText: '跳过',
        success: result => resolve(result.confirm),
        fail: reject
      }));
      if (!confirmed) return;

      const task = repository.listTasks().find(item => item.id === id);
      if (!task || !isOverdueSinglePlan(task) || task.version !== original.version) {
        wx.showToast({ title: '计划已有变动，请刷新后查看', icon: 'none' });
        return;
      }
      const reminder = await cancelWechatReminder(task) ?? task.wechatReminder;
      if (!repository.skipSinglePlan(id)) return;
      if (this.data.todayMoveTime?.id === id) this.cancelTodayMove();

      const inFlight = reminder?.status === 'sending' || reminder?.status === 'unknown';
      const reminderNotice = inFlight ? '请到微信「服务通知」查看原提醒的发送结果。'
        : reminder?.status === 'cancelled' ? '待发送的微信提醒已取消。' : '';
      if (showCalendarChange(task, '已跳过', '关闭提醒或删除', reminderNotice)) return;
      if (inFlight) wx.showModal({ title: '已跳过', content: reminderNotice, showCancel: false });
      else wx.showToast({ title: reminderNotice ? '已跳过，微信提醒已取消' : '已跳过', icon: 'none' });
    } catch (error) {
      wx.showModal({ title: '暂时无法跳过', content: error instanceof Error ? error.message : '请稍后重试。', showCancel: false });
    } finally {
      this.setData({ skippingTaskId: '' });
      this.refresh();
    }
  },
  async toggleTask(event: WechatMiniprogram.CustomEvent<{ id: string }>) {
    const { id } = event.currentTarget.dataset;
    if (id === this.data.movingTaskId || id === this.data.skippingTaskId) return;
    const task = repository.listTasks().find(item => item.id === id);
    if (!task || task.status === 'skipped') return;
    const completed = task.status !== 'completed';
    const cancellation = completed ? cancelWechatReminder(task) : undefined;
    if (cancellation) {
      try { await cancellation; } catch (error) { showWechatReminderError(error); return; }
    }
    try {
      repository.setTaskCompleted(task.id, completed);
    } catch {
      wx.showToast({ title: '计划保存失败，请重试', icon: 'none' });
      return;
    }
    this.refresh();
    if (completed && !showCalendarCompletion(task)) {
      wx.showToast({ title: '又完成一件小事', icon: 'none' });
    }
  },
  onAvatarError() {
    if (this.data.avatarUrl) {
      repository.setAvatar('');
      this.setData({ avatarUrl: '' });
    }
  },
  writeEntry(event: WechatMiniprogram.CustomEvent<{ id?: string }>) { this.openEditor(event.currentTarget.dataset.id); },
  openTask(event: TaskEvent) {
    wx.navigateTo({ url: `/pages/plans/index?edit=${encodeURIComponent(event.currentTarget.dataset.id)}` });
  },
  openPlans() { wx.navigateTo({ url: '/pages/plans/index' }); },
  openProfile() { wx.switchTab({ url: '/pages/profile/index' }); }
});
