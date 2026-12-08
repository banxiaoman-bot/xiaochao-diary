import type { DiaryPageMethods } from '../behaviors/diary-page';

const tabs = [
  { path: '/pages/today/index', label: '今日', icon: 'home' },
  { path: '/pages/journal/index', label: '日记', icon: 'book' },
  { action: 'write', label: '写一篇日记', icon: 'write' },
  { action: 'voice', label: '语音', icon: 'mic' },
  { path: '/pages/profile/index', label: '我的', icon: 'user' }
];

let switching = false;

Component({
  data: { activePath: '/pages/today/index', obscured: false, tabs },
  methods: {
    selectItem(event: WechatMiniprogram.CustomEvent<{ index: number }>) {
      const item = tabs[event.currentTarget.dataset.index];
      if (!item) return;
      const pages = getCurrentPages();
      const page = pages[pages.length - 1] as (WechatMiniprogram.Page.TrivialInstance & DiaryPageMethods) | undefined;
      if (!page) return;
      if (item.action === 'write') page.openEditor?.();
      else if (item.action === 'voice') page.openVoice?.();
      else if (item.path !== this.data.activePath && item.path && !switching) {
        switching = true;
        wx.switchTab({
          url: item.path,
          complete: () => { switching = false; }
        });
      }
    }
  }
});
