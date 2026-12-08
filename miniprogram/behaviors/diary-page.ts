import { diaryShareCard } from '../services/diary-share';

export interface DiaryPageMethods {
  openEditor(id?: string): void;
  openVoice(): void;
}

type DiaryPage = WechatMiniprogram.Page.TrivialInstance & { refresh(): void };

export function shareFromDiaryEditor(this: WechatMiniprogram.Page.TrivialInstance, event: WechatMiniprogram.Page.IShareAppMessageOption) {
  if (event.from === 'button') {
    const editor = this.selectComponent?.('#note-editor');
    if (typeof editor?.getDiaryShareCard === 'function') return editor.getDiaryShareCard() as WechatMiniprogram.Page.ICustomShareContent;
  }
  return diaryShareCard();
}

export const diaryPage = {
  data: { activeSheet: '', editorId: '' },
  onShareAppMessage: shareFromDiaryEditor,
  syncTabBar(this: DiaryPage) {
    this.getTabBar?.()?.setData({ activePath: '/' + this.route, obscured: Boolean(this.data.activeSheet) });
  },
  openEditor(this: DiaryPage, id = '') {
    this.setData({ editorId: id, activeSheet: 'editor' });
    this.getTabBar?.()?.setData({ obscured: true });
  },
  openVoice(this: DiaryPage) {
    this.setData({ activeSheet: 'voice' });
    this.getTabBar?.()?.setData({ obscured: true });
  },
  closeSheet(this: DiaryPage) {
    this.setData({ activeSheet: '' });
    this.getTabBar?.()?.setData({ obscured: false });
    this.refresh();
  }
};
