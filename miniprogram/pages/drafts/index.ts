import { repository } from '../../services/repository';
import { localDate, localTime } from '../../utils/domain';

interface DraftPreview {
  id: string;
  title: string;
  preview: string;
  editedAt: string;
}

Page({
  data: { drafts: [] as DraftPreview[] },
  onShow() {
    const drafts = repository.listEntries().filter(entry => entry.isDraft).map(entry => {
      const excerpt = entry.content?.trim().replace(/\s+/g, ' ') || '';
      const photos = entry.attachments?.length || 0;
      return {
        id: entry.id,
        title: entry.title?.trim() || '无标题草稿',
        preview: Array.from(excerpt).slice(0, 80).join('') || (photos ? `${photos} 张图片` : ''),
        editedAt: Number.isFinite(entry.updatedAt)
          ? `${localDate(new Date(entry.updatedAt))} ${localTime(entry.updatedAt)}`
          : entry.entryDate
      };
    });
    this.setData({ drafts });
  },
  editDraft(event: WechatMiniprogram.CustomEvent<{}, {}, { id: string }>) {
    const { id } = event.currentTarget.dataset;
    if (id) wx.navigateTo({ url: `/pages/editor/index?id=${encodeURIComponent(id)}` });
  },
  removeDraft(event: WechatMiniprogram.CustomEvent<{}, {}, { id: string }>) {
    const { id } = event.currentTarget.dataset;
    if (!id) return;
    wx.showModal({
      title: '移到回收站？',
      content: '30 天内可以在回收站恢复。',
      confirmText: '移到回收站',
      success: result => {
        if (!result.confirm) return;
        repository.removeEntry(id);
        this.onShow();
        wx.showToast({ title: '已移到回收站', icon: 'none' });
      }
    });
  }
});
