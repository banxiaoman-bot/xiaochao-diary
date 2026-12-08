import { diaryShareCard, DiaryShareError, readDiaryShare } from '../../services/diary-share';
import type { SharedDiary } from '../../services/diary-share';
import { discardPhoto } from '../../services/photos';
import { localSharePhotos } from '../../services/share-photos';

function readingDate(date: string): string {
  const parts = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  return parts ? `${parts[1]}年${Number(parts[2])}月${Number(parts[3])}日` : date;
}

Page({
  readAttempt: 0,
  pendingTimer: undefined as ReturnType<typeof setTimeout> | undefined,
  localPhotos: [] as string[],
  previewingPhoto: false,
  data: { shareId: '', token: '', loading: true, pending: false, unavailable: false, error: '', canForward: false,
    entry: null as SharedDiary | null, dateLabel: '', photos: [] as string[], photoError: '' },
  onLoad(options: Record<string, string | undefined>) {
    const { shareId = '', token = '' } = options;
    this.setData({ shareId, token });
  },
  onShow() {
    if (this.previewingPhoto) {
      this.previewingPhoto = false;
      return;
    }
    void this.loadDiary();
  },
  onHide() {
    if (this.previewingPhoto) return;
    this.readAttempt++;
    this.clearPendingTimer();
    this.setData({ entry: null, canForward: false, photos: [], photoError: '' });
  },
  onUnload() {
    this.readAttempt++;
    this.clearPendingTimer();
    this.clearLocalPhotos();
  },
  clearLocalPhotos() {
    this.localPhotos.forEach(discardPhoto);
    this.localPhotos = [];
  },
  clearPendingTimer() {
    if (this.pendingTimer !== undefined) clearTimeout(this.pendingTimer);
    this.pendingTimer = undefined;
  },
  loadDiary() { return this.refreshDiary(0); },
  async refreshDiary(pollCount: number) {
    const { shareId, token } = this.data;
    const attempt = ++this.readAttempt;
    this.clearPendingTimer();
    this.setData({ loading: pollCount === 0, pending: pollCount > 0, error: '', unavailable: false,
      entry: null, canForward: false, photos: [], photoError: '' });
    this.clearLocalPhotos();
    try {
      if (!/^[a-f0-9]{32}$/.test(shareId) || !/^[a-f0-9]{32}$/.test(token)) {
        throw new DiaryShareError('这篇分享不可用。', true);
      }
      const result = await readDiaryShare({ shareId, token });
      if (attempt !== this.readAttempt) return;
      if (result.pending) {
        this.setData({ pending: true });
        if (pollCount < 6) this.pendingTimer = setTimeout(() => void this.refreshDiary(pollCount + 1), 2500);
        return;
      }
      const { entry, canForward, photos } = result;
      let photoError = '';
      try { this.localPhotos = localSharePhotos(photos ?? []); }
      catch { photoError = '照片暂时无法打开。'; }
      this.setData({ entry, dateLabel: readingDate(entry.date), pending: false, canForward: canForward === true, photos: this.localPhotos, photoError });
    } catch (error) {
      if (attempt !== this.readAttempt) return;
      this.setData({
        pending: false,
        error: error instanceof Error ? error.message : '暂时无法打开这篇日记。',
        unavailable: error instanceof DiaryShareError && error.unavailable
      });
    } finally {
      if (attempt === this.readAttempt) this.setData({ loading: false });
    }
  },
  previewPhoto(event: WechatMiniprogram.TouchEvent) {
    const { path } = event.currentTarget.dataset;
    if (!this.data.photos.includes(path)) return;
    this.previewingPhoto = true;
    const result = wx.previewImage({ current: path, urls: this.data.photos }) as unknown as Promise<unknown> | undefined;
    if (typeof result?.catch === 'function') result.catch(() => { this.previewingPhoto = false; });
  },
  openDiaryApp() { wx.switchTab({ url: '/pages/today/index' }); },
  onShareAppMessage() {
    const { canForward, shareId, token, entry } = this.data;
    return diaryShareCard(canForward ? { shareId, token } : undefined, entry?.title);
  }
});
