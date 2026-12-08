import { diaryPage } from '../../behaviors/diary-page';
import { keepAvatar } from '../../services/photos';
import { repository } from '../../services/repository';
import { localDate } from '../../utils/domain';

Page({
  ...diaryPage,
  data: {
    ...diaryPage.data,
    nickname: '', avatarUrl: '',
    entryCount: 0, daysRecorded: 0, donePercent: 0, draftCount: 0, monthLabel: '', monthEntries: 0, monthDone: 0
  },
  onShow() {
    this.syncTabBar();
    this.refresh();
  },
  refresh() {
    const now = new Date();
    const month = localDate(now).slice(0, 7);
    const entries = repository.listEntries();
    const published = entries.filter(item => !item.isDraft);
    const tasks = repository.listTasks().filter(item => item.status !== 'skipped');
    const done = tasks.filter(item => item.status === 'completed');
    const nickname = repository.getNickname();
    this.setData({
      nickname,
      avatarUrl: repository.getAvatar(),
      entryCount: published.length,
      daysRecorded: new Set(published.map(item => item.entryDate)).size,
      donePercent: tasks.length ? Math.round(done.length / tasks.length * 100) : 0,
      draftCount: entries.length - published.length,
      monthLabel: ['一', '二', '三', '四', '五', '六', '七', '八', '九', '十', '十一', '十二'][now.getMonth()] + '月',
      monthEntries: published.filter(item => item.entryDate.startsWith(month)).length,
      monthDone: done.filter(item => item.completedAt && localDate(new Date(item.completedAt)).startsWith(month)).length
    });
  },
  editNickname() {
    wx.showModal({
      title: '设置称呼',
      editable: true,
      content: this.data.nickname,
      placeholderText: '例如：小抄、木木（留空则不显示）',
      confirmText: '保存',
      success: result => {
        if (!result.confirm) return;
        const saved = repository.setNickname(result.content || '');
        this.setData({ nickname: saved });
      }
    });
  },
  onChooseAvatar(event: WechatMiniprogram.CustomEvent<{ avatarUrl?: string }>) {
    const tempPath = event.detail?.avatarUrl;
    if (!tempPath) return;
    try {
      const savedPath = keepAvatar(tempPath);
      const avatarUrl = repository.setAvatar(savedPath);
      this.setData({ avatarUrl });
    } catch {
      wx.showToast({ title: '头像保存失败，请重试', icon: 'none' });
    }
  },
  onAvatarError() {
    if (this.data.avatarUrl) {
      repository.setAvatar('');
      this.setData({ avatarUrl: '' });
    }
  },
  openPreferences() { wx.pageScrollTo({ selector: '#preferences', offsetTop: -84 }); },
  openReview() {
    const { monthLabel, monthEntries, monthDone } = this.data;
    wx.showModal({
      title: `${monthLabel}的小小足迹`,
      content: `这个月写下了 ${monthEntries} 篇日记，完成了 ${monthDone} 件计划。`,
      confirmText: '去看日记',
      cancelText: '关闭',
      success: result => { if (result.confirm) wx.switchTab({ url: '/pages/journal/index' }); }
    });
  },
  openReminders() { wx.navigateTo({ url: '/pages/weekly-review/index' }); },
  openEveningReview() { wx.navigateTo({ url: '/pages/evening-review/index' }); },
  openPlans() { wx.navigateTo({ url: '/pages/plans/index' }); },
  openDraft() { wx.navigateTo({ url: '/pages/drafts/index' }); },
  openRecycleBin() { wx.navigateTo({ url: '/pages/recycle-bin/index' }); },
  showPrivacy() {
    const details = () => wx.showModal({
      title: '隐私保护',
      content: '日记和计划默认保存在本机。语音转写时会将录音交由语音识别服务转成文字，不保留原音频。云备份由你开启。生成分享卡片后，拿到卡片的人可以查看你确认分享的文字和照片。',
      showCancel: false
    });
    if (typeof wx.openPrivacyContract === 'function') wx.openPrivacyContract({ fail: details });
    else details();
  },
  openCloudBackup() { wx.navigateTo({ url: '/pages/cloud-backup/index' }); }
});
