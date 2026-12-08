import { repository } from '../../services/repository';

Page({
  data: { items: [] as WechatMiniprogram.IAnyObject[] },
  onShow() {
    const entries = repository.listEntries(true).filter(item => item.deletedAt).map(item => ({ ...item, type: 'entry', typeName: '日记', name: item.title || '无标题的小日子', remaining: Math.max(1, 30 - Math.floor((Date.now() - (item.deletedAt || 0)) / 86400000)) }));
    const tasks = repository.listTasks(true).filter(item => item.deletedAt).map(item => ({ ...item, type: 'task', typeName: '计划', name: item.title, remaining: Math.max(1, 30 - Math.floor((Date.now() - (item.deletedAt || 0)) / 86400000)) }));
    this.setData({ items: [...entries, ...tasks].sort((a, b) => (b.deletedAt || 0) - (a.deletedAt || 0)) });
  },
  restore(event: WechatMiniprogram.CustomEvent<{ id: string; type: string }>) {
    const { id, type } = event.currentTarget.dataset;
    if (type === 'entry') repository.restoreEntry(id); else repository.restoreTask(id);
    this.onShow(); wx.showToast({ title: type === 'entry' ? '已恢复为私密日记' : '计划已恢复', icon: 'none' });
  },
  purge(event: WechatMiniprogram.CustomEvent<{ id: string; type: string }>) {
    const { id, type } = event.currentTarget.dataset;
    wx.showModal({ title: '彻底删除？', content: '删除后无法恢复，请确认不再需要这项内容。', confirmText: '彻底删除', confirmColor: '#b9665e', success: result => { if (result.confirm) { if (type === 'entry') repository.purgeEntry(id); else repository.purgeTask(id); this.onShow(); } } });
  }
});
