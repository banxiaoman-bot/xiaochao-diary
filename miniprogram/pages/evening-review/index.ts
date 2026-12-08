import { savePlan, showPlanChangeFeedback } from '../../services/plan-changes';
import { addToPhoneCalendar, calendarEventLabel, resolveCalendarEntry, taskCalendarEntry } from '../../services/phone-calendar';
import { repository } from '../../services/repository';
import { localDate, localTime, tomorrowDate } from '../../utils/domain';
import {
  buildEveningReview, canMoveEveningPlan, eveningDraftFields, eveningPlansToSupplement, eveningSupplementContent,
  eveningTomorrowContent
} from '../../utils/evening-review';

const reminderTimeKey = 'xiaochao.evening-review-time.v1';
const calendarIdentity = { id: 'evening-review-daily' };
const defaultTime = '21:00';
const validTime = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
type SupplementPreview = { date: string; plans: ReturnType<typeof eveningPlansToSupplement>['missing'] };
type Review = ReturnType<typeof buildEveningReview>;
type TomorrowPlan = Review['tomorrowPlans'][number];
type TomorrowSelection = {
  date: string;
  options: (TomorrowPlan & { checked: boolean })[];
  selectedCount: number;
  preview: TomorrowPlan[] | null;
};

function readReview(now = new Date()) {
  const { entries, tasks } = repository.backupRecords();
  return buildEveningReview(entries, tasks, now);
}

function unrecordedTomorrowPlans(review: Review): TomorrowPlan[] {
  const recorded = new Set(review.draft?.eveningTomorrowPlanIds);
  return review.tomorrowPlans.filter(plan => !recorded.has(plan.id));
}

function tomorrowSelection(date: string, plans: TomorrowPlan[], selected = new Set<string>()): TomorrowSelection {
  const options = plans.map(plan => ({ ...plan, checked: selected.has(plan.id) }));
  return { date, options, selectedCount: options.filter(plan => plan.checked).length, preview: null };
}

function nextReminder(time: string, now = new Date()) {
  const [hours, minutes] = time.split(':').map(Number);
  const due = new Date(now);
  due.setHours(hours, minutes, 0, 0);
  if (due <= now) due.setDate(due.getDate() + 1);
  return { ...calendarIdentity, title: '小抄日记晚间复盘', taskDate: localDate(due), dueAt: due.getTime(),
    status: 'pending' as const, repeatRule: 'daily' as const, repeatEndAt: null };
}

Page({
  data: {
    today: '', tomorrow: '', completedCount: 0, unfinishedCount: 0,
    movablePlans: [] as ReturnType<typeof buildEveningReview>['movablePlans'],
    tomorrowPlans: [] as ReturnType<typeof buildEveningReview>['tomorrowPlans'],
    draftLabel: '写晚间复盘', opening: false, ready: false, movingPlanId: '',
    canSupplement: false, supplementPreview: null as SupplementPreview | null, tomorrowSelection: null as TomorrowSelection | null,
    reminderTime: defaultTime, calendarTime: '', calendarStatus: 'off', adding: false
  },
  onShow() {
    this.refreshReview();
    this.refreshReminder();
  },
  refreshReview() {
    try {
      const review = readReview();
      const { draft } = review;
      const draftLabel = draft?.deletedAt ? '去回收站找复盘' : draft?.isDraft ? '继续写复盘' : draft ? '查看晚间复盘' : '写晚间复盘';
      this.setData({ today: review.today, tomorrow: review.tomorrow, tomorrowPlans: review.tomorrowPlans,
        movablePlans: review.movablePlans,
        canSupplement: Boolean(draft?.isDraft && !draft.deletedAt),
        completedCount: review.completed.length, unfinishedCount: review.unfinished.length, draftLabel, ready: true, opening: false });
    } catch {
      this.setData({ ready: false, opening: false, canSupplement: false, supplementPreview: null, tomorrowSelection: null,
        movablePlans: [], tomorrowPlans: [] });
    }
  },
  async movePlanToTomorrow(event: WechatMiniprogram.CustomEvent<{}, {}, { id: string }>) {
    if (!this.data.ready || this.data.movingPlanId) return;
    const { id } = event.currentTarget.dataset;
    const now = new Date();
    this.setData({ movingPlanId: id });
    try {
      const task = repository.listTasks().find(item => item.id === id);
      if (!task || !canMoveEveningPlan(task, localDate(now))) return;
      const saved = await savePlan({
        title: task.title, taskDate: tomorrowDate(now), time: task.dueAt ? localTime(task.dueAt) : '',
        priority: task.priority, repeatRule: 'none'
      }, task);
      showPlanChangeFeedback(saved, '已移到明天');
    } catch (error) {
      wx.showModal({ title: '暂时无法移到明天', content: error instanceof Error ? error.message : '请稍后重试。', showCancel: false });
    } finally {
      this.refreshReview();
      this.setData({ movingPlanId: '' });
    }
  },
  writeReview() {
    if (!this.data.ready || this.data.opening) return;
    try {
      const review = readReview();
      const entry = review.draft ?? repository.createEntryOnce({
        id: review.draftId, title: `晚间复盘 · ${review.today.slice(5)}`, entryDate: review.today,
        ...eveningDraftFields(review), isDraft: true, visibility: 'private'
      });
      this.setData({ opening: true, supplementPreview: null, tomorrowSelection: null });
      wx.navigateTo({
        url: entry.deletedAt ? '/pages/recycle-bin/index' : `/pages/editor/index?id=${encodeURIComponent(entry.id)}`,
        fail: () => {
          this.setData({ opening: false });
          wx.showToast({ title: '暂时无法打开复盘，请重试', icon: 'none' });
        }
      });
    } catch {
      this.setData({ opening: false });
      wx.showToast({ title: '暂时无法保存复盘，请重试', icon: 'none' });
    }
  },
  previewCompletedPlans() {
    if (!this.data.canSupplement || this.data.opening) return;
    try {
      const { today, draft, completed } = readReview();
      if (!draft?.isDraft || draft.deletedAt) {
        this.closeSupplementPreview();
        this.refreshReview();
        return;
      }
      const { missing } = eveningPlansToSupplement(draft, completed);
      if (!missing.length) {
        this.closeSupplementPreview();
        wx.showToast({ title: '暂无可补入的计划', icon: 'none' });
        return;
      }
      this.setData({ supplementPreview: { date: today, plans: missing }, tomorrowSelection: null });
    } catch {
      wx.showToast({ title: '暂时无法读取计划，请重试', icon: 'none' });
    }
  },
  closeSupplementPreview() { this.setData({ supplementPreview: null }); },
  confirmCompletedPlans() {
    const preview = this.data.supplementPreview;
    if (!preview || this.data.opening) return;
    try {
      const { today, draft, completed } = readReview();
      if (today !== preview.date || !draft?.isDraft || draft.deletedAt) {
        this.closeSupplementPreview();
        this.refreshReview();
        wx.showToast({ title: '复盘草稿已变动，请重新预览', icon: 'none' });
        return;
      }
      const { recorded, missing } = eveningPlansToSupplement(draft, completed);
      const byId = new Map(missing.map(plan => [plan.id, plan.title]));
      if (preview.plans.some(plan => byId.get(plan.id) !== plan.title)) {
        this.setData({ supplementPreview: missing.length ? { date: today, plans: missing } : null });
        wx.showToast({ title: missing.length ? '计划有变动，请重新确认' : '暂无可补入的计划', icon: 'none' });
        return;
      }
      const saved = repository.supplementEveningDraft(draft.id, draft.version, {
        content: eveningSupplementContent(draft.content, preview.plans),
        eveningCompletedPlans: [...recorded, ...preview.plans]
      });
      if (!saved) throw new Error('草稿已变动');
      this.closeSupplementPreview();
      this.refreshReview();
      wx.showToast({ title: `已补入 ${preview.plans.length} 条计划`, icon: 'none' });
    } catch {
      wx.showToast({ title: '补入失败，请重试', icon: 'none' });
    }
  },
  addTomorrowTask() { wx.navigateTo({ url: '/pages/plans/index?edit=tomorrow' }); },
  editTomorrowTask(event: WechatMiniprogram.CustomEvent<{}, {}, { id: string }>) {
    wx.navigateTo({ url: `/pages/plans/index?edit=${encodeURIComponent(event.currentTarget.dataset.id)}` });
  },
  openTomorrowSelection() {
    if (!this.data.canSupplement || this.data.opening) return;
    try {
      const review = readReview();
      if (!review.draft?.isDraft || review.draft.deletedAt) {
        this.closeTomorrowSelection();
        this.refreshReview();
        return;
      }
      const available = unrecordedTomorrowPlans(review);
      if (!available.length) {
        wx.showToast({ title: '暂无可带入的明日计划', icon: 'none' });
        return;
      }
      this.setData({ tomorrow: review.tomorrow, tomorrowSelection: tomorrowSelection(review.today, available), supplementPreview: null });
    } catch {
      wx.showToast({ title: '暂时无法读取计划，请重试', icon: 'none' });
    }
  },
  closeTomorrowSelection() { this.setData({ tomorrowSelection: null }); },
  chooseTomorrowPlans(event: WechatMiniprogram.CustomEvent<{ value: string[] }>) {
    const selection = this.data.tomorrowSelection;
    if (!selection || selection.preview) return;
    this.setData({ tomorrowSelection: tomorrowSelection(selection.date, selection.options, new Set(event.detail.value)) });
  },
  previewTomorrowPlans() {
    const selection = this.data.tomorrowSelection;
    if (!selection?.selectedCount) return;
    this.setData({ tomorrowSelection: { ...selection, preview: selection.options.filter(plan => plan.checked) } });
  },
  applySelectedTomorrowPlans() {
    this.previewTomorrowPlans();
    if (this.data.tomorrowSelection?.preview?.length) this.confirmTomorrowPlans();
  },
  returnToTomorrowSelection() {
    const selection = this.data.tomorrowSelection;
    if (selection) this.setData({ tomorrowSelection: { ...selection, preview: null } });
  },
  confirmTomorrowPlans() {
    const selection = this.data.tomorrowSelection;
    if (!selection?.preview?.length || this.data.opening) return;
    const { preview } = selection;
    try {
      const review = readReview();
      const { draft } = review;
      if (selection.date !== review.today || !draft?.isDraft || draft.deletedAt) {
        this.closeTomorrowSelection();
        this.refreshReview();
        wx.showToast({ title: '复盘草稿已变动，请重新预览', icon: 'none' });
        return;
      }
      const available = unrecordedTomorrowPlans(review);
      const byId = new Map(available.map(plan => [plan.id, plan]));
      const changed = preview.some(plan => {
        const current = byId.get(plan.id);
        return !current || current.title !== plan.title || current.time !== plan.time || current.priorityLabel !== plan.priorityLabel;
      });
      if (changed) {
        const selected = new Set(preview.map(plan => plan.id));
        this.setData({ tomorrowSelection: available.length ? tomorrowSelection(review.today, available, selected) : null });
        this.refreshReview();
        wx.showToast({ title: available.length ? '明日计划有变动，请重新预览' : '暂无可带入的明日计划', icon: 'none' });
        return;
      }
      const saved = repository.supplementEveningDraft(draft.id, draft.version, {
        content: eveningTomorrowContent(draft.content, preview),
        eveningTomorrowPlanIds: [...(draft.eveningTomorrowPlanIds ?? []), ...preview.map(plan => plan.id)]
      });
      if (!saved) throw new Error('草稿已变动');
      this.closeTomorrowSelection();
      this.refreshReview();
      wx.showToast({ title: `已带入 ${preview.length} 条计划`, icon: 'none' });
    } catch {
      wx.showToast({ title: '带入失败，请重试', icon: 'none' });
    }
  },
  refreshReminder() {
    const entry = taskCalendarEntry(calendarIdentity);
    let selected = this.data.reminderTime;
    try {
      const stored = wx.getStorageSync(reminderTimeKey);
      if (typeof stored === 'string' && validTime.test(stored)) selected = stored;
    } catch {
      // Keep the selected time while local storage is temporarily unavailable.
    }
    this.setData({ reminderTime: selected, calendarStatus: entry?.status ?? 'off',
      calendarTime: entry ? localTime(entry.dueAt) : '' });
  },
  changeTime(event: WechatMiniprogram.CustomEvent<{ value: string }>) {
    const time = event.detail.value;
    if (!validTime.test(time) || this.data.adding) return;
    try {
      wx.setStorageSync(reminderTimeKey, time);
      this.setData({ reminderTime: time });
    } catch {
      wx.showToast({ title: '提醒时间保存失败，请重试', icon: 'none' });
    }
  },
  async addReminder() {
    if (this.data.adding || taskCalendarEntry(calendarIdentity)) return;
    this.setData({ adding: true });
    try {
      const added = await addToPhoneCalendar(nextReminder(this.data.reminderTime), 0);
      if (added) wx.showToast({ title: '已添加每日复盘提醒', icon: 'none' });
    } catch (error) {
      wx.showModal({ title: '手机日历', content: error instanceof Error ? error.message : '添加日历失败，请稍后重试。', showCancel: false });
    } finally {
      this.setData({ adding: false });
      this.refreshReminder();
    }
  },
  manageReminder() {
    const entry = taskCalendarEntry(calendarIdentity);
    if (!entry || this.data.adding) return;
    const update = (found: boolean) => {
      try {
        resolveCalendarEntry(calendarIdentity, entry, found);
        this.refreshReminder();
      } catch {
        wx.showToast({ title: '日历状态保存失败，请重试', icon: 'none' });
      }
    };
    const event = calendarEventLabel(entry);
    if (entry.status === 'pending') {
      wx.showModal({ title: '确认复盘日程', content: `请在手机日历查找 ${event}。`, confirmText: '找到了', cancelText: '没找到',
        success: result => { if (result.confirm || result.cancel) update(result.confirm); } });
      return;
    }
    wx.showModal({ title: '原复盘日程已删除？', content: `改时间或关闭提醒时，请先在手机日历删除重复日程 ${event}。`,
      confirmText: '已删除', success: result => { if (result.confirm) update(false); } });
  }
});
