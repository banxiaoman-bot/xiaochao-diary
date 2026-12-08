import { repository } from '../../services/repository';
import { localDate } from '../../utils/domain';
import { buildWeeklyReview, weeklyDraftContent } from '../../utils/weekly-review';

type Review = ReturnType<typeof buildWeeklyReview>;

function readReview(now = new Date()): Review {
  const { entries, tasks } = repository.backupRecords();
  return buildWeeklyReview(entries, tasks, now);
}

Page({
  data: {
    start: '', end: '', groups: [] as Review['groups'], journals: [] as Review['journals'],
    draftLabel: '写复盘', ready: false, opening: false
  },
  onShow() { this.refresh(); },
  refresh() {
    try {
      const { start, end, journals, groups, draft } = readReview();
      let draftLabel = '写复盘';
      if (draft) {
        draftLabel = draft.deletedAt ? '去回收站找复盘' : draft.isDraft ? '继续写复盘' : '查看周复盘';
      }
      this.setData({ start, end, journals, groups, draftLabel, ready: true, opening: false });
    } catch {
      this.setData({ ready: false, opening: false });
    }
  },
  openDiary(event: WechatMiniprogram.CustomEvent<{}, {}, { id: string }>) {
    const { id } = event.currentTarget.dataset;
    if (id) this.navigate(`/pages/editor/index?id=${encodeURIComponent(id)}`, '暂时无法打开日记，请重试');
  },
  writeReview() {
    if (!this.data.ready || this.data.opening) return;
    const now = new Date();
    try {
      const review = readReview(now);
      const existing = review.draft;
      const entry = existing ?? repository.createEntryOnce({
        id: review.draftId, title: `周复盘 · ${review.start.slice(5)} 至 ${review.end.slice(5)}`,
        content: weeklyDraftContent(review), entryDate: localDate(now), isDraft: true, visibility: 'private'
      });
      if (entry.deletedAt) {
        this.navigate('/pages/recycle-bin/index', '暂时无法打开回收站，请重试');
        return;
      }
      const failure = existing ? '暂时无法打开周复盘，请重试' : '草稿已保存，可从草稿箱打开';
      this.navigate(`/pages/editor/index?id=${encodeURIComponent(entry.id)}`, failure);
    } catch {
      wx.showToast({ title: '暂时无法保存周复盘，请重试', icon: 'none' });
    }
  },
  navigate(url: string, failure: string) {
    if (this.data.opening) return;
    this.setData({ opening: true });
    wx.navigateTo({
      url,
      fail: () => {
        this.refresh();
        wx.showToast({ title: failure, icon: 'none' });
      }
    });
  },
  openReminders() {
    wx.showModal({
      title: '计划提醒',
      content: '在全部计划里，可以把有具体时间的单次、每天或每周计划添加到手机日历。重复计划添加一次即可按周期提醒。',
      confirmText: '查看计划',
      cancelText: '关闭',
      success: result => { if (result.confirm) this.navigate('/pages/plans/index', '暂时无法打开计划，请重试'); }
    });
  }
});
