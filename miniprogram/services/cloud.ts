import { CLOUD_ENV_ID } from '../config/cloud';

let initialized = false;

export function cloudConfigured(): boolean {
  return Boolean(CLOUD_ENV_ID && wx.cloud);
}

export function cloudClient(): WxCloud {
  if (!cloudConfigured()) throw new Error('请先配置微信云开发环境');
  if (!initialized) {
    wx.cloud.init({ env: CLOUD_ENV_ID });
    initialized = true;
  }
  return wx.cloud;
}
