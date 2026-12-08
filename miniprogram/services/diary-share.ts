import type { Entry } from '../types/models';
import { createId } from '../utils/domain';
import { cloudClient } from './cloud';

export interface ShareLink {
  shareId: string;
  token: string;
}

export type DiaryShare = { revision: number } & (
  { active: false } | ({ active: true } & ShareLink & (
    { audience: 'card'; codeEnd?: never; photoCount?: number; title?: string } |
    { audience: 'friend' | 'group'; codeEnd?: never; photoCount?: never } |
    { audience?: never; codeEnd: string; photoCount?: never }
  ))
);

export interface SharedDiary {
  title: string;
  content: string;
  date: string;
}

export interface DiaryCardPlan {
  share: DiaryShare;
  link?: ShareLink;
  pending?: boolean;
}

export interface PendingDiaryCard {
  link: ShareLink;
  revision: number;
  entryVersion: number;
}

function pendingCardKey(entryId: string): string { return `xiaochao.pending-card.${entryId}`; }

export function pendingDiaryCard(entryId: string): PendingDiaryCard | undefined {
  return wx.getStorageSync(pendingCardKey(entryId)) || undefined;
}

export function savePendingDiaryCard(entryId: string, card: PendingDiaryCard): void {
  wx.setStorageSync(pendingCardKey(entryId), card);
}

export function clearPendingDiaryCard(entryId: string): void {
  wx.removeStorageSync(pendingCardKey(entryId));
}

export class DiaryShareError extends Error {
  constructor(message: string, readonly unavailable = false, readonly retryable = false) { super(message); }
}

async function callShare<T>(action: string, data: WechatMiniprogram.IAnyObject = {}): Promise<T> {
  const { result } = await cloudClient().callFunction({ name: 'diaryShare', data: { action, ...data } }).catch(error => {
    const code = typeof error?.errCode === 'number' ? error.errCode : undefined;
    console.warn('日记分享请求未完成', { action, code });
    throw new DiaryShareError(action === 'stageCardPhotos' ? '照片上传中断，请重新生成卡片。' : '分享服务暂时没有响应，请重试。', false, true);
  });
  if (typeof result === 'object' && result?.ok === true) return result as T;
  throw new DiaryShareError(
    typeof result === 'object' && typeof result?.message === 'string' ? result.message : '暂时无法使用日记分享。',
    typeof result === 'object' && result?.unavailable === true
  );
}

export async function diaryShareStatus(entryId: string): Promise<DiaryShare> {
  return (await callShare<{ share: DiaryShare }>('status', { entryId })).share;
}

export function prepareDiaryCard(entryId: string): Promise<DiaryCardPlan> {
  return callShare('prepareCard', { entryId });
}

export async function reserveDiaryCard(entryId: string, card: PendingDiaryCard): Promise<DiaryShare> {
  return (await callShare<{ share: DiaryShare }>('reserveCard', { entryId, revision: card.revision, cardToken: card.link.token })).share;
}

export async function publishDiaryCard(entry: Entry, revision: number, photos: string[] = [], cardToken?: string): Promise<DiaryShare> {
  const { id, title, content, entryDate } = entry;
  const token = cardToken ? { cardToken } : {};
  const publish = { entryId: id, title, content, date: entryDate, revision, ...token };
  if (!photos.length) return (await callShare<{ share: DiaryShare }>('publishCard', publish)).share;

  const photoUploadId = createId('photos');
  const data = photos.join('.');
  const partSize = 48000;
  const upload = { entryId: id, revision, photoUploadId, ...token };
  try {
    for (let offset = 0; offset < data.length; offset += partSize) {
      const chunk = data.slice(offset, offset + partSize);
      const part = { ...upload, offset, chunk };
      const { nextOffset } = await callShare<{ nextOffset: number }>('stageCardPhotos', part).catch(error => {
        if (error instanceof DiaryShareError && error.retryable) return callShare<{ nextOffset: number }>('stageCardPhotos', part);
        throw error;
      });
      if (nextOffset !== offset + chunk.length) throw new Error('照片还没有传完，请重新生成卡片。');
    }
    return (await callShare<{ share: DiaryShare }>('publishCard', { ...publish, photoUploadId, photoUploadSize: data.length })).share;
  } catch (error) {
    await callShare('discardCardPhotos', upload).catch(() => {});
    throw error;
  }
}

export async function revokeDiaryShare(entryId: string, revision: number): Promise<DiaryShare> {
  const { share } = await callShare<{ share: DiaryShare }>('revoke', { entryId, revision });
  try { clearPendingDiaryCard(entryId); } catch { /* The cloud revision prevents a stale retry. */ }
  return share;
}

export async function confirmDiaryShareRevocation(entryId: string, revision?: number, pending = false): Promise<DiaryShare | undefined> {
  const confirmed = await new Promise<boolean>((resolve, reject) => wx.showModal({
    title: '撤回这篇日记的分享？',
    content: '撤回后，原卡片和转发的卡片都打不开日记。聊天中已经发出的卡片标题仍会保留。',
    confirmText: '撤回分享',
    success: result => resolve(result.confirm),
    fail: reject
  }));
  if (!confirmed) return;
  if (revision !== undefined) return revokeDiaryShare(entryId, revision);
  const share = await diaryShareStatus(entryId);
  return share.active || pending ? revokeDiaryShare(entryId, share.revision) : share;
}

export async function readDiaryShare(link: ShareLink): Promise<{
  pending?: false; entry: SharedDiary; canForward?: true; photos?: string[];
} | { pending: true }> {
  return callShare('read', { ...link });
}

export function diaryShareCard(link?: ShareLink, title?: string): WechatMiniprogram.Page.ICustomShareContent {
  return {
    title: link ? title?.trim() || '分享给你的一篇日记' : '小抄日记',
    imageUrl: '/assets/diary-share-cover.jpg',
    path: link ? `/pages/shared-diary/index?shareId=${link.shareId}&token=${link.token}` : '/pages/today/index'
  };
}
