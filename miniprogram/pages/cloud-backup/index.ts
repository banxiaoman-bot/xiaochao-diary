import {
  automaticBackupEnabled, automaticBackupNote, manualCloudBackup, manualCloudRestore,
  ongoingAutomaticBackup, setAutomaticBackup
} from '../../services/automatic-backup';
import { CloudBackupError, cloudBackupConfigured, latestCloudBackup } from '../../services/cloud-backup';
import type { CloudBackupSummary } from '../../services/cloud-backup';

function backupDate(timestamp: number): string {
  const date = new Date(timestamp);
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

Page({
  unloaded: false,
  data: {
    configured: false, loading: false, busy: false, failed: false,
    automatic: false, automaticNote: '',
    backup: null as CloudBackupSummary | null, lastBackupAt: '', status: ''
  },
  onShow() {
    this.unloaded = false;
    const configured = cloudBackupConfigured();
    this.setData({ configured, automatic: automaticBackupEnabled() });
    if (configured) void this.refresh();
  },
  onUnload() {
    this.unloaded = true;
    if (this.data.busy) wx.hideLoading();
  },
  toggleAutomatic(event: WechatMiniprogram.SwitchChange) {
    const { value } = event.detail;
    const { backup, loading, failed } = this.data;
    try {
      setAutomaticBackup(value, loading || failed ? undefined : backup);
    } catch {
      wx.showToast({ title: '设置未保存，请重试', icon: 'none' });
    }
    this.setData({ automatic: automaticBackupEnabled(), automaticNote: automaticBackupNote() });
  },
  async refresh() {
    if (this.data.busy || this.data.loading) return;
    this.setData({ loading: true, failed: false });
    try {
      await ongoingAutomaticBackup();
      const backup = await latestCloudBackup();
      if (!this.unloaded) this.showBackup(backup);
    } catch {
      if (!this.unloaded) this.setData({ failed: true });
    } finally {
      if (!this.unloaded) this.setData({ loading: false, automaticNote: automaticBackupNote() });
    }
  },
  showBackup(backup: CloudBackupSummary | null) {
    this.setData({
      backup,
      lastBackupAt: backup ? backupDate(backup.createdAt) : ''
    });
  },
  askBackup() {
    if (this.data.busy || this.data.loading || this.data.failed || !this.data.configured) return;
    wx.showModal({
      title: this.data.backup ? '更新云端备份？' : '备份本机记录？',
      content: this.data.backup
        ? '本机的日记、草稿、计划和可读取的照片将替换当前云端备份。云端若有未恢复的记录，请先恢复到本机。'
        : '日记、草稿、计划和可读取的照片将上传到当前微信账号的私有云备份。',
      confirmText: '备份',
      success: result => { if (result.confirm) void this.backupToCloud(); }
    });
  },
  async backupToCloud() {
    if (this.data.busy) return;
    this.setData({ busy: true, status: '' });
    wx.showLoading({ title: '正在备份', mask: true });
    try {
      const backup = await manualCloudBackup(this.data.backup);
      if (this.unloaded) return;
      this.showBackup(backup);
      this.setData({ status: backup.missingPhotos ? `备份已完成，${backup.missingPhotos} 张旧照片的原文件已找不到。` : '已备份到当前微信账号。' });
    } catch (error) {
      if (!this.unloaded) {
        this.setData({ status: error instanceof CloudBackupError ? error.message : '备份未完成，当前云端备份仍可使用。' });
      }
    } finally {
      if (!this.unloaded) {
        wx.hideLoading();
        this.setData({ busy: false });
        void this.refresh();
      }
    }
  },
  askRestore() {
    const backup = this.data.backup;
    if (!backup || this.data.busy || this.data.loading) return;
    wx.showModal({
      title: '恢复云端备份？',
      content: `备份中有 ${backup.entryCount} 条日记和草稿、${backup.taskCount} 项计划、${backup.photoCount} 张照片。只补回本机缺少的记录，同一条记录保留本机版本。`,
      confirmText: '恢复',
      success: result => { if (result.confirm) void this.restoreFromCloud(backup); }
    });
  },
  async restoreFromCloud(backup: CloudBackupSummary) {
    if (this.data.busy) return;
    this.setData({ busy: true, status: '' });
    wx.showLoading({ title: '正在恢复', mask: true });
    try {
      const count = await manualCloudRestore(backup);
      if (this.unloaded) return;
      this.setData({
        status: count.entries || count.tasks
          ? `已恢复 ${count.entries} 条日记和草稿、${count.tasks} 项计划。`
          : '这份备份里的记录已在本机。'
      });
    } catch (error) {
      if (!this.unloaded) {
        this.setData({ status: error instanceof CloudBackupError ? error.message : '恢复未完成，本机记录已保留。' });
      }
    } finally {
      if (!this.unloaded) {
        wx.hideLoading();
        this.setData({ busy: false });
        void this.refresh();
      }
    }
  }
});
