import {
  confirmDiaryShareRevocation, diaryShareCard, diaryShareStatus, publishDiaryCard
} from '../../services/diary-share';
import type { DiaryShare } from '../../services/diary-share';
import { repository } from '../../services/repository';
import { encodeSharePhotos } from '../../services/share-photos';
import type { Attachment } from '../../types/models';

function savedEntry(id: string) {
  return repository.listEntries().find(entry => entry.id === id && !entry.isDraft);
}

Page({
  data: {
    entryId: '', title: '', content: '', date: '',
    loading: true, busy: false, error: '', attachments: [] as Attachment[],
    share: null as DiaryShare | null
  },
  onLoad(options: Record<string, string | undefined>) {
    const id = options.id ?? '';
    this.setData({ entryId: /^[a-zA-Z0-9_-]{1,160}$/.test(id) ? id : '' });
  },
  onShow() { if (!this.data.busy) void this.refreshShare(); },
  async refreshShare() {
    if (this.data.busy) return;
    const entry = savedEntry(this.data.entryId);
    if (!entry) {
      this.setData({ loading: false, error: '这篇已保存的日记不可用。', share: null });
      return;
    }
    this.setData({ title: entry.title, content: entry.content, date: entry.entryDate, attachments: entry.attachments,
      loading: true, error: '', share: null });
    try {
      this.applyShare(await diaryShareStatus(entry.id), entry.textShareState === 'pending');
    } catch (error) {
      this.setData({ error: error instanceof Error ? error.message : '暂时无法读取分享状态。' });
    } finally {
      this.setData({ loading: false });
    }
  },
  applyShare(share: DiaryShare, preservePending = false) {
    this.setData({ share, error: '' });
    // A status read can finish before a publish request whose response was lost.
    if (!share.active && preservePending) return;
    try {
      repository.setDiaryShareState(this.data.entryId, share.active ? 'active' : undefined);
    } catch {
      wx.showToast({ title: '云端已更新，本机状态待刷新', icon: 'none' });
    }
  },
  async generateCard() {
    const { entryId, share, busy, title, content, date, attachments } = this.data;
    if (busy || !share || share.active) return;
    const photoPaths = attachments.map(photo => photo.filePath);
    if (!content.trim() && !photoPaths.length) {
      wx.showToast({ title: '请分享有正文或照片的日记', icon: 'none' });
      return;
    }
    this.setData({ busy: true });
    try {
      const confirmed = await new Promise<boolean>((resolve, reject) => wx.showModal({
        title: '生成微信分享卡片？',
        content: photoPaths.length
          ? `拿到卡片的人都能查看文字和 ${photoPaths.length} 张照片，也可以转发。你随时可以撤回。`
          : '拿到卡片的人都能查看标题和正文，也可以转发。你随时可以撤回分享。',
        confirmText: '生成卡片',
        success: result => resolve(result.confirm),
        fail: reject
      }));
      if (!confirmed) return;
      const entry = savedEntry(entryId);
      if (!entry || entry.title !== title || entry.content !== content || entry.entryDate !== date) {
        throw new Error('日记已变动，请刷新并核对文字。');
      }
      let photos: string[] = [];
      if (photoPaths.length) {
        if (JSON.stringify(entry.attachments.map(photo => photo.filePath)) !== JSON.stringify(photoPaths)) {
          throw new Error('照片已变动，请刷新并核对照片。');
        }
        const canvas = await new Promise<WechatMiniprogram.Canvas>((resolve, reject) => {
          wx.createSelectorQuery().select('#share-photo-canvas').node(result => {
            const node = result?.node as WechatMiniprogram.Canvas | undefined;
            if (typeof node?.createImage === 'function') resolve(node);
            else reject(new Error('暂时无法处理分享照片。'));
          }).exec();
        });
        photos = await encodeSharePhotos(canvas, photoPaths);
      }
      if (!repository.setDiaryShareState(entryId, 'pending')) throw new Error('这篇日记已不可用。');
      this.applyShare(await publishDiaryCard(entry, share.revision, photos));
      wx.showToast({ title: '卡片已生成', icon: 'none' });
    } catch (error) {
      const message = error instanceof Error ? error.message : '分享暂时未完成。';
      this.setData({ busy: false });
      await this.refreshShare();
      wx.showModal({ title: '请核对分享', content: message, showCancel: false });
    } finally {
      this.setData({ busy: false });
    }
  },
  async revokeShare() {
    const { share, entryId, busy } = this.data;
    if (busy || !share?.active) return;
    this.setData({ busy: true });
    try {
      const revoked = await confirmDiaryShareRevocation(entryId, share.revision);
      if (!revoked) return;
      this.applyShare(revoked);
      wx.showToast({ title: '已撤回分享', icon: 'none' });
    } catch (error) {
      const message = error instanceof Error ? error.message : '暂时无法撤回。';
      this.setData({ busy: false });
      await this.refreshShare();
      wx.showModal({ title: '请核对分享状态', content: message, showCancel: false });
    } finally {
      this.setData({ busy: false });
    }
  },
  onShareAppMessage() {
    const { share, busy } = this.data;
    if (!busy && share?.active && share.audience === 'card') return diaryShareCard(share, share.title);
    return diaryShareCard();
  }
});
