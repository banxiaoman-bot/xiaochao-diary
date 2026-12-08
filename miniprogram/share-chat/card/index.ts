import { CLOUD_ENV_ID } from '../cloud-config';

interface DiaryText { title: string; content: string; date: string }
interface ShareLink { shareId: string; token: string }

const unavailable = '这篇分享不可用，可能未向你开放或已撤回。';
let initialized = false;

async function callShare<T>(data: WechatMiniprogram.IAnyObject): Promise<T> {
  if (!CLOUD_ENV_ID || !wx.cloud) throw new Error('分享服务尚未配置。');
  if (!initialized) {
    // Independent subpackages cannot import the main package's cloud setup.
    wx.cloud.init({ env: CLOUD_ENV_ID });
    initialized = true;
  }
  const { result } = await wx.cloud.callFunction({ name: 'diaryShare', data }).catch(() => {
    throw new Error('分享服务暂时无法连接，请联网后重试。');
  });
  if (typeof result === 'object' && result?.ok === true) return result as T;
  throw new Error(typeof result === 'object' && typeof result?.message === 'string' ? result.message : unavailable);
}

function chatRoomProof(useBoundRoom: boolean): Promise<string> {
  return new Promise((resolve, reject) => {
    const success = (res: { cloudID?: string }) => res.cloudID ? resolve(res.cloudID) : fail();
    const fail = () => reject(new Error('请从原微信会话打开这张卡片。'));
    if (useBoundRoom && typeof wx.getChatToolInfo === 'function') {
      wx.getChatToolInfo({ success, fail });
    } else if (!useBoundRoom && typeof wx.getGroupEnterInfo === 'function') {
      wx.getGroupEnterInfo({ allowSingleChat: true, needGroupOpenID: true, success, fail });
    } else fail();
  });
}

Page({
  link: null as ShareLink | null,
  readAttempt: 0,
  data: { entry: null as DiaryText | null, loading: true, error: '', hasLink: false },
  onLoad(options: Record<string, string | undefined>) {
    const { shareId, token } = options;
    if (shareId && token && /^[a-f0-9]{32}$/.test(shareId) && /^[a-f0-9]{32}$/.test(token)) {
      this.link = { shareId, token };
      this.setData({ hasLink: true });
    } else {
      this.setData({ loading: false, error: '请打开好友发来的日记卡片，或从自己的日记选择分享。' });
    }
  },
  onShow() { if (this.link) void this.readCard(); },
  onHide() {
    this.readAttempt++;
    if (this.link) this.setData({ entry: null });
  },
  onUnload() { this.readAttempt++; },
  openDiaryApp() { wx.switchTab({ url: '/pages/today/index' }); },
  async readCard() {
    if (!this.link) return;
    const attempt = ++this.readAttempt;
    this.setData({ loading: true, error: '', entry: null });
    try {
      const category = typeof wx.getApiCategory === 'function' ? wx.getApiCategory() : '';
      const chatCloudId = await chatRoomProof(category === 'chatTool');
      const { entry } = await callShare<{ entry: DiaryText }>({ action: 'read', ...this.link, chatCloudId });
      if (attempt === this.readAttempt) this.setData({ entry });
    } catch (error) {
      if (attempt === this.readAttempt) this.setData({ error: error instanceof Error ? error.message : unavailable });
    } finally {
      if (attempt === this.readAttempt) this.setData({ loading: false });
    }
  }
});
