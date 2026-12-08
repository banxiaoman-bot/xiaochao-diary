import { diaryPage } from '../../behaviors/diary-page';
import { confirmDiaryShareRevocation } from '../../services/diary-share';
import { repository } from '../../services/repository';
import type { Attachment, Entry } from '../../types/models';
import { localDate } from '../../utils/domain';

const monthNames = ['一', '二', '三', '四', '五', '六', '七', '八', '九', '十', '十一', '十二'];

interface TimelineEntry extends Entry {
  day: string;
  weekday: string;
  time: string;
  displayTitle: string;
  tagsText: string;
  isShared: boolean;
  previews: Attachment[];
}

interface TimelineMonth {
  key: string;
  label: string;
  year: string;
  entries: TimelineEntry[];
}

interface CalendarDay {
  key: string;
  date?: string;
  day?: number;
  today?: boolean;
  selected?: boolean;
  hasEntry?: boolean;
}

Page({
  ...diaryPage,
  data: {
    ...diaryPage.data,
    filters: [{ value: 'all', label: '全部' }, { value: 'private', label: '仅自己' }, { value: 'shared', label: '已分享' }],
    filter: 'all', viewMode: 'timeline', count: 0, totalEntries: 0, recordedDays: 0, draftCount: 0,
    groups: [] as TimelineMonth[], emptyMessage: '', query: '', showSearch: false,
    monthKey: '', calendarLabel: '', weekdays: ['一', '二', '三', '四', '五', '六', '日'],
    calendarDays: [] as CalendarDay[], selectedDate: '', revokingEntryId: '',
    readingEntry: null as (TimelineEntry & { fullDate: string }) | null
  },
  onShow() {
    this.syncTabBar();
    this.refresh();
  },
  refresh() {
    const { filter, query, viewMode, selectedDate } = this.data;
    const today = localDate();
    const monthKey = this.data.monthKey || today.slice(0, 7);
    const allEntries = repository.listEntries();
    const published = allEntries.filter(entry => !entry.isDraft);
    const draftCount = allEntries.length - published.length;
    const search = query.trim().toLowerCase();
    const matching = published.filter(entry =>
      (filter === 'all' || (entry.textShareState ? 'shared' : 'private') === filter) &&
      (!search || [entry.title, entry.content, ...entry.tags].some(value => value.toLowerCase().includes(search))));
    const monthEntries = viewMode === 'calendar' ? matching.filter(entry => entry.entryDate.startsWith(monthKey)) : matching;
    const visible = viewMode === 'calendar' && selectedDate
      ? monthEntries.filter(entry => entry.entryDate === selectedDate) : monthEntries;

    const groups = new Map<string, TimelineMonth>();
    visible.sort((a, b) => b.entryDate.localeCompare(a.entryDate) || b.createdAt - a.createdAt);
    for (const entry of visible) {
      const [year, month, day] = entry.entryDate.split('-');
      const key = entry.entryDate.slice(0, 7);
      let group = groups.get(key);
      if (!group) {
        group = { key, label: monthNames[Number(month) - 1] + '月', year, entries: [] };
        groups.set(key, group);
      }
      const date = new Date(Number(year), Number(month) - 1, Number(day));
      const writtenAt = new Date(entry.createdAt);
      group.entries.push({
        ...entry, day, weekday: '周' + '日一二三四五六'[date.getDay()],
        time: `${String(writtenAt.getHours()).padStart(2, '0')}:${String(writtenAt.getMinutes()).padStart(2, '0')}`,
        displayTitle: entry.title || '无标题的小日子',
        tagsText: entry.tags.map(tag => '# ' + tag).join('  '),
        isShared: Boolean(entry.textShareState),
        previews: entry.attachments.slice(0, 3)
      });
    }

    const [year, month] = monthKey.split('-').map(Number);
    const calendarDays: CalendarDay[] = [];
    if (viewMode === 'calendar') {
      const datesWithEntries = new Set(monthEntries.map(entry => entry.entryDate));
      const offset = (new Date(year, month - 1, 1).getDay() + 6) % 7;
      for (let i = 0; i < offset; i++) calendarDays.push({ key: `space-${i}` });
      for (let day = 1; day <= new Date(year, month, 0).getDate(); day++) {
        const date = `${monthKey}-${String(day).padStart(2, '0')}`;
        calendarDays.push({ key: date, date, day, today: date === today, selected: date === selectedDate, hasEntry: datesWithEntries.has(date) });
      }
    }
    const emptyMessage = search ? '没有找到匹配的日记。'
      : viewMode === 'calendar' ? '这段时间还没有日记。'
      : filter !== 'all' ? '这个范围还没有日记。' : '这里还没有日记，把今天的第一个瞬间写下来吧。';

    this.setData({
      groups: [...groups.values()], count: visible.length, totalEntries: published.length, draftCount,
      recordedDays: new Set(published.map(entry => entry.entryDate)).size,
      emptyMessage, monthKey, calendarLabel: `${year}年 ${month}月`, calendarDays
    });
  },
  setFilter(event: WechatMiniprogram.CustomEvent<{ value: string }>) {
    this.setData({ filter: event.currentTarget.dataset.value });
    this.refresh();
  },
  setView(event: WechatMiniprogram.CustomEvent<{ mode: string }>) {
    this.setData({ viewMode: event.currentTarget.dataset.mode });
    this.refresh();
  },
  toggleSearch() {
    this.setData({ showSearch: !this.data.showSearch, query: '' });
    this.refresh();
  },
  onSearch(event: WechatMiniprogram.CustomEvent<{ value: string }>) {
    this.setData({ query: event.detail.value });
    this.refresh();
  },
  changeMonth(event: WechatMiniprogram.CustomEvent<{ offset: number }>) {
    const [year, month] = this.data.monthKey.split('-').map(Number);
    const date = new Date(year, month - 1 + Number(event.currentTarget.dataset.offset), 1);
    this.setData({ monthKey: localDate(date).slice(0, 7), selectedDate: '' });
    this.refresh();
  },
  toggleDate(event: WechatMiniprogram.CustomEvent<{ date: string }>) {
    const { date } = event.currentTarget.dataset;
    this.setData({ selectedDate: this.data.selectedDate === date ? '' : date });
    this.refresh();
  },
  async revokeShare(event: WechatMiniprogram.TouchEvent) {
    const { id } = event.currentTarget.dataset;
    const entry = repository.listEntries().find(item => item.id === id);
    if (this.data.revokingEntryId || !entry?.textShareState) return;
    this.setData({ revokingEntryId: id });
    try {
      if (!await confirmDiaryShareRevocation(id, undefined, entry.textShareState === 'pending')) return;
      repository.setDiaryShareState(id, undefined);
      this.refresh();
      wx.showToast({ title: '已撤回分享', icon: 'none' });
    } catch (error) {
      wx.showModal({ title: '请核对分享状态', content: error instanceof Error ? error.message : '暂时无法撤回分享。', showCancel: false });
    } finally {
      this.setData({ revokingEntryId: '' });
    }
  },
  stopScroll() {},
  openDrafts() { wx.navigateTo({ url: '/pages/drafts/index' }); },
  writeEntry() { this.openEditor(); },
  openEntry(event: WechatMiniprogram.CustomEvent<{ id: string }>) {
    const entry = repository.listEntries().find(item => item.id === event.currentTarget.dataset.id && !item.isDraft);
    if (!entry) return;
    const [year, month, day] = entry.entryDate.split('-');
    const writtenAt = new Date(entry.createdAt);
    const time = `${String(writtenAt.getHours()).padStart(2, '0')}:${String(writtenAt.getMinutes()).padStart(2, '0')}`;
    const fullDate = year && month && day ? `${year}年${Number(month)}月${Number(day)}日 ${time}` : `${entry.entryDate} ${time}`;
    this.setData({
      readingEntry: {
        ...entry,
        day: day || '',
        weekday: '',
        time,
        fullDate,
        displayTitle: entry.title || '无标题的小日子',
        tagsText: entry.tags.map(tag => '# ' + tag).join('  '),
        isShared: Boolean(entry.textShareState),
        previews: entry.attachments
      }
    });
    this.getTabBar?.()?.setData({ obscured: true });
  },
  closeReader() {
    this.setData({ readingEntry: null });
    this.getTabBar?.()?.setData({ obscured: Boolean(this.data.activeSheet) });
  },
  editReadingEntry() {
    const id = this.data.readingEntry?.id;
    this.setData({ readingEntry: null });
    if (id) this.openEditor(id);
  },
  previewReadingPhoto(event: WechatMiniprogram.CustomEvent<{ path: string }>) {
    const urls = this.data.readingEntry?.attachments.map(item => item.filePath) ?? [];
    const { path } = event.currentTarget.dataset;
    if (urls.includes(path)) wx.previewImage({ current: path, urls });
  }
});
