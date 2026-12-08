import { repository } from '../../services/repository';
import { savePlan, showPlanChangeFeedback } from '../../services/plan-changes';
import {
  addToPhoneCalendar, CALENDAR_LEAD_MINUTES, calendarChangeMessage, calendarEventLabel, canAddToCalendar,
  resolveCalendarEntry, showCalendarCompletion, taskCalendarEntry
} from '../../services/phone-calendar';
import {
  cancelWechatReminder, openWechatReminderSettings, refreshWechatReminders, setWechatReminder, showWechatReminderError,
  wechatReminderEligible, wechatRemindersAvailable
} from '../../services/wechat-reminders';
import { canSkipOccurrence, isOverdue, isSkippedSinglePlan, localDate, localTime, nextMinuteToday, taskSchedule, tomorrowDate } from '../../utils/domain';
import type { RepeatRule, Task } from '../../types/models';

type TaskEvent = WechatMiniprogram.CustomEvent<{}, {}, { id: string }>;
type RestoreDay = 'today' | 'tomorrow';
const repeats: RepeatRule[] = ['none', 'daily', 'weekly', 'monthly'];
const detailStatuses: Record<Task['status'], string> = { pending: '待完成', completed: '已完成', skipped: '已跳过' };
const planFilters = [
  { value: 'today', label: '今日' },
  { value: 'future', label: '未来' },
  { value: 'overdue', label: '已逾期' },
  { value: 'completed', label: '已完成' },
  { value: 'skipped', label: '已跳过' }
];
const allPlanFilters = [{ value: 'all', label: '全部' }, ...planFilters];
const checkServiceNotices = '请到微信消息列表打开「服务通知」，查看是否收到这条提醒。';

interface ReminderCard {
  label?: string;
  help?: string;
  setLabel?: string;
  editLabel?: string;
  canCancel?: boolean;
  openSettings?: boolean;
}

interface CalendarReminder {
  status: 'added' | 'pending' | 'available' | 'unavailable';
  label: string;
  help?: string;
  summary?: string;
}

interface ReminderSettings {
  taskId: string;
  title: string;
  calendar: CalendarReminder;
  wechat: ReminderCard;
}

function calendarReminder(task: Task, now: number): CalendarReminder {
  const skipped = task.status === 'skipped';
  if (task.repeatAdvanced || (skipped && (task.repeatRule ?? 'none') !== 'none')) {
    return { status: 'unavailable', label: skipped ? '本次已跳过' : '重复日历',
      help: '可在这组计划的后续待办里管理日历。' };
  }
  const calendar = taskCalendarEntry(task);
  if (skipped) {
    return calendar
      ? { status: calendar.status, label: '原日历事件待处理', help: calendarChangeMessage(task, '关闭提醒或删除') }
      : { status: 'unavailable', label: '已跳过' };
  }
  if (calendar?.status === 'pending') return { status: 'pending', label: '待确认', help: '请确认手机日历中是否已有这项日程。' };
  if (calendar?.status === 'added') {
    const timing = calendar.alarmOffset === 0 ? '到点' : calendar.alarmOffset ? `提前 ${calendar.alarmOffset / 60} 分钟` : '';
    const interval = task.repeatRule === 'daily' ? 'day' : task.repeatRule === 'weekly' ? 'week' : undefined;
    const matchesTime = task.dueAt === calendar.dueAt || Boolean(calendar.repeatInterval && task.dueAt &&
      task.dueAt >= calendar.dueAt && localTime(task.dueAt) === localTime(calendar.dueAt) &&
      (calendar.repeatInterval === 'day' || new Date(task.dueAt).getDay() === new Date(calendar.dueAt).getDay()));
    const matches = calendar.repeatInterval === interval && matchesTime && calendar.title === task.title.trim();
    const label = matches ? (calendar.repeatInterval ? '已添加重复日历' : '已添加') : '原日历事件待处理';
    const help = matches ? (timing ? `${timing}提醒` : '提前时间以手机日历为准。') : `${calendarEventLabel(calendar)} · 请在手机日历处理。`;
    const summary = task.status === 'pending' && task.dueAt && task.dueAt > now
      ? (matches ? (timing ? `日历${timing}` : '日历已添加') : '日历原事件待处理') : undefined;
    return { status: 'added', label, help, summary };
  }
  if (canAddToCalendar(task)) return { status: 'available', label: '未添加' };
  if (task.status === 'completed') return { status: 'unavailable', label: '计划已完成' };
  if (task.repeatRule === 'monthly') return { status: 'unavailable', label: '按月重复', help: '可在手机日历里手动添加。' };
  const help = task.dueAt ? '改到未来时间后可添加。' : '先为计划设置具体日期和时间。';
  return { status: 'unavailable', label: '未添加', help };
}

function reminderCard(task: Task, now: number, available: boolean): ReminderCard {
  const reminder = task.wechatReminder;
  if (reminder?.pendingEdit) return { label: '微信改期待确认', editLabel: '继续改期', canCancel: true };
  if (reminder?.status === 'unknown') return { label: '微信发送结果待确认', help: checkServiceNotices };
  if (reminder?.status === 'sending') return { label: '微信提醒发送中' };
  if (reminder?.status === 'queued') return { label: '微信到点提醒已设置', canCancel: true,
    help: `${localDate(new Date(reminder.dueAt))} ${localTime(reminder.dueAt)} · 到点提醒` };
  if (reminder?.status === 'sent' && reminder.dueAt === task.dueAt) return { label: '微信提醒已发送' };
  if (!available || !wechatReminderEligible(task, 0)) return {};

  const expired = task.dueAt <= now;
  if (reminder?.status === 'registering') {
    return expired ? { label: '微信提醒时间已过', editLabel: '改期重设', canCancel: true }
      : { label: '微信提醒待同步', setLabel: '继续设置', canCancel: true };
  }

  const consentIssue = task.wechatReminderConsentIssue;
  const sendFailed = reminder?.status === 'failed';
  const authFailed = sendFailed && reminder.failureReason === 'authorization';
  if (consentIssue || sendFailed) {
    const label = consentIssue === 'disabled' ? '微信订阅开关已关闭' : consentIssue === 'declined' ? '微信提醒未授权'
      : authFailed ? '微信提醒授权已失效' : '微信提醒发送失败';
    const openSettings = Boolean(consentIssue || authFailed);
    if (expired) return { label, help: '提醒时间已过，请先改期。', editLabel: '改期重设', openSettings };
    const help = consentIssue === 'disabled' ? '在授权设置里开启订阅消息，再回来重新授权。'
      : openSettings ? '如果微信没弹出授权框，可以先检查授权设置。' : undefined;
    return { label, help, setLabel: '重新授权', openSettings };
  }
  if (!expired && reminder?.status === 'cancelled' && reminder.dueAt !== task.dueAt) return { setLabel: '重新授权' };
  return expired ? {} : { setLabel: '微信到点提醒' };
}

function reminderSettingsFor(task: Task, now: number, available: boolean): ReminderSettings {
  const wechat = reminderCard(task, now, available);
  if (!wechat.label && !wechat.setLabel) {
    if (task.status === 'completed') wechat.label = '计划已完成';
    else if (task.status === 'skipped') wechat.label = '本次已跳过';
    else {
      wechat.label = '未设置';
      wechat.help = wechatReminderEligible(task, now) ? '请在手机微信里设置提醒。'
        : wechatReminderEligible(task, 0) ? '改到未来时间后可设置。' : '适用于设有具体日期和时间的单次重要计划。';
    }
  }
  return { taskId: task.id, title: task.title, calendar: calendarReminder(task, now), wechat };
}

interface ReminderPlanDetails {
  title: string;
  dateLabel: string;
  statusLabel: string;
  canComplete: boolean;
}

function planDateLabel(task: Task): string {
  return [
    task.taskDate || (task.dueAt ? localDate(new Date(task.dueAt)) : '无日期'),
    task.dueAt ? localTime(task.dueAt) : task.timePeriod
  ].filter(Boolean).join(' ');
}

function restorePlanForm(task: Task, day: RestoreDay, now: Date, chosenTime = '') {
  const date = day === 'today' ? localDate(now) : tomorrowDate(now);
  const originalTime = task.dueAt ? localTime(task.dueAt) : '';
  const { dueAt } = taskSchedule(date, originalTime);
  const needsTime = Boolean(originalTime) && day === 'today' && !(dueAt && dueAt > now.getTime());
  const canChooseTime = needsTime || (day === 'tomorrow' && Boolean(originalTime));
  const earliest = needsTime ? nextMinuteToday(now) : '00:00';
  const chosenDueAt = taskSchedule(date, chosenTime).dueAt;
  const validChoice = canChooseTime && earliest && chosenDueAt && chosenDueAt > now.getTime() &&
    localDate(new Date(chosenDueAt)) === date;
  const defaultTime = needsTime ? '' : originalTime;
  const time = validChoice ? chosenTime : defaultTime;
  return { id: task.id, title: task.title, day, date, needsTime, canChooseTime, earliest, time, timeLabel: time || task.timePeriod || '全天' };
}

Page({
  data: {
    tasks: [] as WechatMiniprogram.IAnyObject[], filter: 'today', editing: false, editId: '',
    title: '', note: '', taskDate: '', time: '', repeatRule: 'none' as RepeatRule, priority: 'normal',
    query: '', searching: false, searchFilter: 'all',
    filters: planFilters.map(item => ({ ...item, active: item.value === 'today' })),
    repeatOptions: ['不重复', '每天', '每周', '每月'], datePlaceholder: '选择日期', timePlaceholder: '全天任务',
    repeatIndex: 0, repeatPlaceholder: '不重复', normalPriority: true, highPriority: false,
    calendarAddingId: '', calendarLeadMinutes: CALENDAR_LEAD_MINUTES, editingOccurrenceOnly: false,
    reminderBusyId: '', togglingTaskId: '', savingTask: false,
    restorePlan: null as ReturnType<typeof restorePlanForm> | null, restoringPlan: false,
    reminderSettings: null as ReminderSettings | null,
    reminderTaskId: '', reminderPlan: null as ReminderPlanDetails | null, completingReminderPlan: false
  },
  onLoad(options: Record<string, string | undefined>) {
    if (options.reminderTask) {
      const task = repository.listTasks().find(item => item.id === options.reminderTask);
      const filter = task?.status === 'completed' ? 'completed' : task?.status === 'skipped' ? 'skipped'
        : task?.taskDate && task.taskDate > localDate() ? 'future' : 'today';
      this.setData({ reminderTaskId: options.reminderTask, filter });
      return;
    }
    if (options.edit === 'new' || options.edit === 'tomorrow') {
      this.showEditor();
      if (options.edit === 'tomorrow') {
        const date = tomorrowDate();
        this.setData({ taskDate: date, datePlaceholder: date, filter: 'future' });
      }
      return;
    }
    const task = repository.listTasks().find(item => item.id === options.edit);
    if (task) this.editTaskDetails(task);
  },
  editTask(event: TaskEvent) {
    const task = repository.listTasks().find(item => item.id === event.currentTarget.dataset.id);
    if (task) this.editTaskDetails(task);
  },
  editTaskDetails(task: Task) {
    const pending = task.wechatReminder?.pendingEdit;
    const time = pending?.time ?? (task.dueAt ? localTime(task.dueAt) : '');
    const taskDate = pending?.taskDate ?? task.taskDate ?? '';
    const repeatRule = task.repeatRule ?? 'none';
    const repeatIndex = Math.max(0, repeats.indexOf(repeatRule));
    this.setData({
      editing: true, editId: task.id, title: pending?.title ?? task.title, note: pending?.note ?? task.note ?? '', taskDate, time,
      editingOccurrenceOnly: Boolean(task.repeatAdvanced),
      repeatRule, repeatIndex, priority: task.priority,
      datePlaceholder: taskDate || '选择日期',
      timePlaceholder: time || task.timePeriod || '全天任务',
      repeatPlaceholder: this.data.repeatOptions[repeatIndex],
      normalPriority: task.priority === 'normal', highPriority: task.priority === 'high'
    });
  },
  onShow() {
    this.refresh();
    this.syncReminderSettings(repository.listTasks());
  },
  syncReminderSettings(tasks: Task[]) {
    void refreshWechatReminders(tasks).then(changed => {
      if (changed) this.refresh();
    }).catch(() => {});
  },
  stopScroll() {},
  openReminderSettings(event: TaskEvent) {
    const task = repository.listTasks().find(item => item.id === event.currentTarget.dataset.id);
    if (!task) return;
    this.setData({ reminderSettings: reminderSettingsFor(task, Date.now(), wechatRemindersAvailable()) });
    this.syncReminderSettings([task]);
  },
  openEditorReminderSettings() {
    const task = repository.listTasks().find(item => item.id === this.data.editId);
    if (!task) return;
    this.setData({
      editing: false,
      reminderSettings: reminderSettingsFor(task, Date.now(), wechatRemindersAvailable())
    });
    this.syncReminderSettings([task]);
  },
  closeReminderSettings() { this.setData({ reminderSettings: null }); },
  refresh() {
    const now = new Date();
    const today = localDate(now);
    const query = this.data.query.trim().toLowerCase();
    const searching = Boolean(query);
    const filter = searching ? this.data.searchFilter : this.data.filter;
    const showReminders = wechatRemindersAvailable();
    const allTasks = repository.listTasks();
    const tasks = allTasks
      .filter(task => {
        if (query && !task.title.toLowerCase().includes(query) && !(task.note ?? '').toLowerCase().includes(query)) return false;
        if (filter === 'all') return true;
        if (filter === 'skipped') return task.status === 'skipped';
        if (task.status === 'skipped') return false;
        if (filter === 'today') return task.taskDate === today || isOverdue(task, now);
        if (filter === 'future') return Boolean(task.taskDate && task.taskDate > today);
        if (filter === 'overdue') return isOverdue(task, now);
        return task.status === 'completed';
      })
      .map(task => {
        const skipped = task.status === 'skipped';
        const overdue = isOverdue(task, now);
        const calendar = calendarReminder(task, now.getTime());
        const reminder = task.wechatReminder;
        const wechatTime = task.status === 'pending' && reminder?.status === 'queued' && reminder.dueAt > now.getTime()
          ? (reminder.dueAt === task.dueAt ? '微信到点' : '微信原时间') : '';
        return {
          ...task, skipped, overdue, completed: task.status === 'completed',
          canSkip: canSkipOccurrence(task, now),
          canRestore: isSkippedSinglePlan(task),
          checkedText: task.status === 'completed' ? '✓' : '',
          dateLabel: planDateLabel(task),
          statusLabel: overdue ? '已逾期' : detailStatuses[task.status],
          repeatLabel: ({ none: searching ? '单次' : '', daily: '每天', weekly: '每周', monthly: '每月' })[task.repeatRule ?? 'none'],
          reminderSummary: [calendar.summary, wechatTime].filter(Boolean).join(' · ')
        };
      });
    const filters = searching ? allPlanFilters : planFilters;
    this.setData({ tasks, hasTasks: tasks.length > 0, searching, filters: filters.map(item => ({ ...item, active: item.value === filter })) });
    if (this.data.reminderSettings) {
      const task = allTasks.find(item => item.id === this.data.reminderSettings?.taskId);
      this.setData({ reminderSettings: task ? reminderSettingsFor(task, now.getTime(), showReminders) : null });
    }
    const { reminderTaskId } = this.data;
    if (!reminderTaskId) return;
    const task = allTasks.find(item => item.id === reminderTaskId);
    if (!task) {
      const deleted = repository.listTasks(true).some(item => item.id === reminderTaskId && item.deletedAt);
      this.closeReminderPlan();
      wx.showToast({ title: deleted ? '这项计划已删除' : '本机找不到这项计划', icon: 'none' });
      return;
    }
    this.setData({ reminderPlan: {
      title: task.title, dateLabel: planDateLabel(task), statusLabel: detailStatuses[task.status],
      canComplete: task.status === 'pending'
    } });
  },
  closeReminderPlan() {
    if (!this.data.completingReminderPlan) this.setData({ reminderTaskId: '', reminderPlan: null });
  },
  async completeReminderPlan() {
    if (this.data.completingReminderPlan || !this.data.reminderTaskId) return;
    const task = repository.listTasks().find(item => item.id === this.data.reminderTaskId);
    if (!task || task.status !== 'pending') { this.refresh(); return; }
    this.setData({ completingReminderPlan: true });
    try {
      await this.updateTaskCompletion(task, true);
    } finally {
      this.setData({ completingReminderPlan: false });
    }
  },
  async enableWechatReminder(event: TaskEvent) {
    if (this.data.reminderBusyId) return;
    const task = repository.listTasks().find(item => item.id === event.currentTarget.dataset.id);
    if (!task || !reminderCard(task, Date.now(), wechatRemindersAvailable()).setLabel || !wechatReminderEligible(task)) {
      this.refresh();
      return;
    }
    this.setData({ reminderBusyId: task.id });
    try {
      const reminder = await setWechatReminder(task);
      if (reminder?.status === 'queued' && reminder.dueAt === task.dueAt) wx.showToast({ title: '已设置微信到点提醒' });
      else if (reminder?.status === 'unknown') showWechatReminderError(new Error(checkServiceNotices));
      else if (!reminder) wx.showToast({ title: '请在提醒面板查看授权状态', icon: 'none' });
      else showWechatReminderError(new Error('这项计划的云端提醒已有变动，请查看当前状态。'));
    } catch (error) {
      showWechatReminderError(error);
    } finally {
      this.setData({ reminderBusyId: '' });
      this.refresh();
    }
  },
  openWechatAuthorization() { openWechatReminderSettings(); },
  async clearWechatReminder(event: TaskEvent) {
    if (this.data.reminderBusyId) return;
    const task = repository.listTasks().find(item => item.id === event.currentTarget.dataset.id);
    if (!task) return;
    this.setData({ reminderBusyId: task.id });
    try {
      const result = await cancelWechatReminder(task);
      if (result?.status === 'cancelled') wx.showToast({ title: '微信提醒已取消', icon: 'none' });
      else if (result) showWechatReminderError(new Error('提醒已进入发送流程，请查看微信服务通知。'));
    } catch (error) {
      showWechatReminderError(error);
    } finally {
      this.setData({ reminderBusyId: '' });
      this.refresh();
    }
  },
  setFilter(event: WechatMiniprogram.CustomEvent<{}, {}, { value: string }>) {
    const { value } = event.currentTarget.dataset;
    this.setData(this.data.searching ? { searchFilter: value } : { filter: value });
    this.refresh();
  },
  onSearch(event: WechatMiniprogram.CustomEvent<{ value: string }>) {
    const query = event.detail.value;
    this.setData({ query, searchFilter: this.data.searching && query.trim() ? this.data.searchFilter : 'all' });
    this.refresh();
  },
  clearSearch() {
    this.setData({ query: '', searchFilter: 'all' });
    this.refresh();
  },
  showEditor() {
    const today = localDate();
    this.setData({ editing: true, editingOccurrenceOnly: false, editId: '', title: '', note: '', taskDate: today, time: '', repeatRule: 'none', repeatIndex: 0, priority: 'normal', normalPriority: true, highPriority: false, datePlaceholder: today, timePlaceholder: '全天任务', repeatPlaceholder: '不重复' });
  },
  hideEditor() {
    if (!this.data.savingTask) this.setData({ editing: false });
  },
  onTitle(event: WechatMiniprogram.CustomEvent<{ value: string }>) { this.setData({ title: event.detail.value }); },
  onNote(event: WechatMiniprogram.CustomEvent<{ value: string }>) { this.setData({ note: event.detail.value }); },
  onDate(event: WechatMiniprogram.CustomEvent<{ value: string }>) { this.setData({ taskDate: event.detail.value, datePlaceholder: event.detail.value || '选择日期' }); },
  clearDate() { this.setData({ taskDate: '', time: '', datePlaceholder: '选择日期', timePlaceholder: '全天任务' }); },
  onTime(event: WechatMiniprogram.CustomEvent<{ value: string }>) { this.setData({ time: event.detail.value, timePlaceholder: event.detail.value || '全天任务' }); },
  clearTime() { this.setData({ time: '', timePlaceholder: '全天任务' }); },
  onRepeat(event: WechatMiniprogram.CustomEvent<{ value: string }>) { const index = Number(event.detail.value); this.setData({ repeatIndex: index, repeatRule: repeats[index], repeatPlaceholder: this.data.repeatOptions[index] }); },
  onPriority(event: WechatMiniprogram.CustomEvent<{ value: string }>) { const value = event.currentTarget.dataset.value; this.setData({ priority: value, normalPriority: value === 'normal', highPriority: value === 'high' }); },
  async saveTask() {
    if (this.data.savingTask) return;
    const { editId, note, taskDate, time, repeatRule, priority } = this.data;
    const title = this.data.title.trim();
    if (!title) { wx.showToast({ title: '先写下要做什么', icon: 'none' }); return; }
    const existing = repository.listTasks().find(item => item.id === editId);
    if (editId && !existing) {
      wx.showToast({ title: '这项计划已不可用', icon: 'none' });
      return;
    }
    try {
      const saving = savePlan({ title, note, taskDate, time, repeatRule, priority: priority as Task['priority'] }, existing);
      if (saving instanceof Promise) this.setData({ savingTask: true });
      const saved = saving instanceof Promise ? await saving : saving;
      if (canAddToCalendar(saved.task)) this.setData({ filter: taskDate > localDate() ? 'future' : 'today' });
      this.setData({ editing: false });
      this.refresh();
      showPlanChangeFeedback(saved);
      if (!existing && (canAddToCalendar(saved.task) || wechatReminderEligible(saved.task))) {
        this.setData({ reminderSettings: reminderSettingsFor(saved.task, Date.now(), wechatRemindersAvailable()) });
      }
    } catch (error) {
      this.refresh();
      wx.showModal({ title: '计划暂未保存', content: error instanceof Error ? error.message : '请稍后重试。', showCancel: false });
    } finally {
      if (this.data.savingTask) this.setData({ savingTask: false });
    }
  },
  async addCalendar(event: TaskEvent) {
    if (this.data.calendarAddingId) return;
    const task = repository.listTasks().find(item => item.id === event.currentTarget.dataset.id);
    if (!task) return;
    this.setData({ calendarAddingId: task.id });
    try {
      const added = await addToPhoneCalendar(task);
      if (added) {
        wx.showToast({
          title: added.alarmOffset === 0 ? '已添加，到点提醒' : '已添加到日历',
          icon: added.alarmOffset === 0 ? 'none' : 'success'
        });
      }
    } catch (error) {
      wx.showModal({
        title: '手机日历', content: error instanceof Error ? error.message : '添加日历失败，请稍后重试。',
        showCancel: false
      });
    } finally {
      this.setData({ calendarAddingId: '' });
      this.refresh();
    }
  },
  checkCalendar(event: TaskEvent) {
    const { id } = event.currentTarget.dataset;
    const task = repository.listTasks().find(item => item.id === id);
    if (!task || task.repeatAdvanced || this.data.calendarAddingId ||
        (task.status === 'skipped' && (task.repeatRule ?? 'none') !== 'none')) return;
    const entry = taskCalendarEntry(task);
    if (!entry) return;
    const update = (found: boolean) => {
      try {
        resolveCalendarEntry(task, entry, found);
        this.refresh();
      } catch {
        wx.showToast({ title: '暂时无法保存日历状态', icon: 'none' });
      }
    };
    if (entry.status === 'added') {
      const kind = entry.repeatInterval ? '原重复系列' : '原日程';
      wx.showModal({
        title: `${kind}已删除？`,
        content: `请先在手机日历删除${kind} ${calendarEventLabel(entry)}。${task.status === 'skipped' ? '' : '确认后即可按当前计划重新添加。'}`,
        confirmText: '已删除',
        success: result => { if (result.confirm) update(false); }
      });
      return;
    }
    wx.showModal({
      title: '确认日历状态', content: `请在手机日历查看事件 ${calendarEventLabel(entry)}。`,
      confirmText: '找到了', cancelText: '没找到',
      success: result => { if (result.confirm || result.cancel) update(result.confirm); }
    });
  },
  skipTask(event: TaskEvent) {
    try {
      if (!repository.skipTaskOccurrence(event.currentTarget.dataset.id)) return;
    } catch {
      wx.showToast({ title: '计划保存失败，请重试', icon: 'none' });
      return;
    }
    this.refresh();
    wx.showToast({ title: '已跳过本次', icon: 'none' });
  },
  openRestorePlan(event: TaskEvent) {
    if (this.data.restoringPlan) return;
    const task = repository.listTasks().find(item => item.id === event.currentTarget.dataset.id);
    if (!task || !isSkippedSinglePlan(task)) return;
    this.setData({ restorePlan: restorePlanForm(task, 'today', new Date()), reminderSettings: null });
  },
  closeRestorePlan() {
    if (!this.data.restoringPlan) this.setData({ restorePlan: null });
  },
  chooseRestoreDay(event: WechatMiniprogram.CustomEvent<{}, {}, { day: RestoreDay }>) {
    const form = this.data.restorePlan;
    if (!form || this.data.restoringPlan) return;
    const { day } = event.currentTarget.dataset;
    const task = repository.listTasks().find(item => item.id === form.id);
    if (task && isSkippedSinglePlan(task)) {
      this.setData({ restorePlan: restorePlanForm(task, day, new Date(), day === form.day ? form.time : '') });
    }
  },
  chooseRestoreTime(event: WechatMiniprogram.CustomEvent<{ value: string }>) {
    const form = this.data.restorePlan;
    if (form?.canChooseTime && !this.data.restoringPlan) {
      this.setData({ restorePlan: { ...form, time: event.detail.value } });
    }
  },
  async confirmRestorePlan() {
    const form = this.data.restorePlan;
    if (!form || this.data.restoringPlan) return;
    const task = repository.listTasks().find(item => item.id === form.id);
    if (!task || !isSkippedSinglePlan(task)) {
      this.closeRestorePlan();
      this.refresh();
      wx.showToast({ title: '这项计划已变动', icon: 'none' });
      return;
    }
    const current = restorePlanForm(task, form.day, new Date(), form.time);
    const dateChanged = current.date !== form.date;
    if (dateChanged || current.time !== form.time || (current.needsTime && !current.time)) {
      this.setData({ restorePlan: current });
      const timeMessage = current.needsTime ? '请选择今天稍后的时间' : '请选择有效的计划时间';
      wx.showToast({ title: dateChanged ? '日期已变，请重新确认' : timeMessage, icon: 'none' });
      return;
    }

    this.setData({ restoringPlan: true });
    try {
      const cancellation = cancelWechatReminder(task);
      if (cancellation) await cancellation;
      const restored = repository.restoreSkippedSinglePlan(task.id, current.date, current.time);
      if (!restored) throw new Error('这项计划已变动。');
      this.setData({ restorePlan: null, filter: restored.taskDate === localDate() ? 'today' : 'future' });
      this.refresh();
      showPlanChangeFeedback({ task: restored, scheduleChanged: true, stoppedRepeat: false, reminderNotice: '' }, '已恢复待办');
    } catch (error) {
      wx.showModal({ title: '暂时无法恢复', content: error instanceof Error ? error.message : '请稍后重试。', showCancel: false });
    } finally {
      this.setData({ restoringPlan: false });
    }
  },
  toggleTask(event: TaskEvent) {
    const task = repository.listTasks().find(item => item.id === event.currentTarget.dataset.id);
    if (!task || task.status === 'skipped') return;
    return this.updateTaskCompletion(task, task.status !== 'completed');
  },
  async updateTaskCompletion(task: Task, completed: boolean) {
    if (this.data.togglingTaskId === task.id) return;
    this.setData({ togglingTaskId: task.id });
    try {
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
      if (completed) showCalendarCompletion(task);
    } finally {
      this.setData({ togglingTaskId: '' });
    }
  },
  removeTask(event: TaskEvent) {
    const id = event.currentTarget.dataset.id;
    const task = repository.listTasks().find(item => item.id === id);
    if (!task) return;
    const calendarNote = calendarChangeMessage(task, '删除');
    const stopsRepeat = !task.repeatAdvanced && task.status !== 'skipped' && (task.repeatRule ?? 'none') !== 'none';
    wx.showModal({
      title: stopsRepeat ? '移到回收站并停止重复？' : '移到回收站？',
      content: ['30 天内可以恢复。', calendarNote].filter(Boolean).join('\n'),
      success: async result => {
        if (!result.confirm) return;
        try {
          const current = repository.listTasks().find(item => item.id === id);
          if (!current) return;
          const cancellation = cancelWechatReminder(current);
          if (cancellation) await cancellation;
          repository.removeTask(id);
          this.refresh();
        } catch (error) {
          showWechatReminderError(error);
        }
      }
    });
  }
});
