import { shareFromDiaryEditor } from '../../behaviors/diary-page';

Page({
  closing: false,
  data: { ready: false, entryId: '' },
  onShareAppMessage: shareFromDiaryEditor,
  onLoad(options: Record<string, string | undefined>) {
    this.closing = false;
    if (!options.id && options.drafts === 'true') {
      wx.redirectTo({ url: '/pages/drafts/index' });
      return;
    }
    let entryId = options.id || '';
    try {
      entryId = decodeURIComponent(entryId);
    } catch {
      // Older links may have passed the ID without encoding.
    }
    this.setData({ ready: true, entryId });
  },
  closeEditor() {
    if (this.closing) return;
    this.closing = true;
    wx.navigateBack({
      fail: () => wx.switchTab({ url: '/pages/journal/index', fail: () => { this.closing = false; } })
    });
  }
});
