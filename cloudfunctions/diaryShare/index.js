const { createHash, randomBytes } = require('crypto');
const cloud = require('wx-server-sdk');

cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });
const shares = cloud.database().collection('diaryShares');
const appId = process.env.ALLOWED_APPID?.trim() || '';
const unavailable = '这篇分享不可用，可能未向你开放或已撤回。';
const photoBudget = 580000;
const photoChunkSize = 48000;
const clearedPhotoUpload = { photoUploadId: '', photoUploadData: '', photoUploadSize: 0 };
const clearedPendingCard = { pendingToken: '', pendingUntil: 0 };
const pendingLifetime = 30 * 60 * 1000;

class ShareError extends Error {}

function requireShare(condition, message) {
  if (!condition) throw new ShareError(message);
}

function key(...parts) {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 32);
}

async function find(id) {
  return (await shares.where({ _id: id }).limit(1).get()).data[0];
}

function describe(id, record) {
  const status = { revision: record?.revision ?? 0, active: record?.active === true };
  if (!status.active) return status;
  const link = { ...status, shareId: id, token: record.token };
  if (record.audience === 'card') {
    const card = { ...link, audience: 'card', title: record.title };
    return record.photos?.length ? { ...card, photoCount: record.photos.length } : card;
  }
  return record.audience ? { ...link, audience: record.audience } : { ...link, codeEnd: record.codeEnd };
}

async function chatFromWeChat(cloudId) {
  if (typeof cloudId !== 'string' || !/^[a-zA-Z0-9_-]{16,512}$/.test(cloudId)) return null;
  // Fetch the proof here. The call's JSON body must never supply trusted room data.
  const { list } = await cloud.getOpenData({ list: [cloudId] });
  const result = list?.find(item => item.cloudID === cloudId);
  const data = result?.data;
  if (!data || result.errCode || data.watermark?.appid !== appId) return null;
  const single = data.chat_type === 1 && !data.opengid;
  const group = data.chat_type === 3 && !data.open_single_roomid;
  const roomId = single ? data.open_single_roomid : group ? data.opengid : null;
  if (typeof roomId !== 'string' || !/^[a-zA-Z0-9_-]{1,160}$/.test(roomId)) return null;
  return { audience: single ? 'friend' : 'group', roomKey: key('chat-room', appId, data.chat_type, roomId) };
}

async function myCode(owner) {
  const code = key('view-code', appId, owner).slice(0, 20).toUpperCase();
  const id = key('code-record', appId, code);
  let record = await find(id);
  if (!record) {
    try {
      await shares.add({ data: { _id: id, kind: 'code', owner } });
      return code;
    } catch (error) {
      record = await find(id);
      if (!record) throw error;
    }
  }
  requireShare(record.kind === 'code' && record.owner === owner, '暂时无法生成查看码。');
  return code;
}

async function change(id, current, data) {
  const changed = { ...data, revision: (current?.revision ?? 0) + 1, updatedAt: Date.now() };
  if (current) {
    const { stats } = await shares.where({ _id: id, revision: current.revision }).update({ data: changed });
    requireShare(stats.updated === 1, '分享状态已变动，请刷新后重试。');
  } else {
    try {
      await shares.add({ data: { _id: id, ...changed } });
    } catch (error) {
      if (await find(id)) throw new ShareError('分享状态已变动，请刷新后重试。');
      throw error;
    }
  }
  return describe(id, changed);
}

async function stageCardPhotos(id, current, owner, event) {
  const { photoUploadId, offset, chunk } = event;
  requireShare(!current?.active && typeof photoUploadId === 'string' && /^[a-zA-Z0-9_-]{1,100}$/.test(photoUploadId) &&
    Number.isSafeInteger(offset) && offset >= 0 && typeof chunk === 'string' && chunk.length > 0 &&
    chunk.length <= photoChunkSize && offset + chunk.length <= photoBudget + 8 && /^[A-Za-z0-9+/=.]+$/.test(chunk),
  '照片上传数据无效，请重新生成卡片。');
  const sameUpload = current?.photoUploadId === photoUploadId;
  const staged = sameUpload ? current.photoUploadData : '';
  const next = offset + chunk.length;
  if (offset < staged.length) {
    requireShare(staged.slice(offset, next) === chunk, '照片上传已变动，请重新生成卡片。');
    return { nextOffset: next };
  }
  requireShare(offset === staged.length, '照片上传尚未完整，请重新生成卡片。');
  const data = { photoUploadId, photoUploadData: staged + chunk, photoUploadSize: next };
  if (current) {
    const filter = { _id: id, revision: current.revision, active: false };
    if (current.photoUploadId !== undefined) {
      Object.assign(filter, { photoUploadId: current.photoUploadId, photoUploadSize: current.photoUploadSize });
    }
    const { stats } = await shares.where(filter).update({ data });
    requireShare(stats.updated === 1, '照片上传已变动，请重新生成卡片。');
  } else {
    await shares.add({ data: { _id: id, kind: 'share', owner, revision: 0, active: false, ...data } });
  }
  return { nextOffset: next };
}

async function dispatch(event, owner) {
  if (event.action === 'myCode') return { code: await myCode(owner) };
  if (event.action === 'read') {
    const { shareId, token } = event;
    requireShare(typeof shareId === 'string' && /^[a-f0-9]{32}$/.test(shareId) &&
      typeof token === 'string' && /^[a-f0-9]{32}$/.test(token), unavailable);
    let record = await find(shareId);
    if (record?.kind === 'share' && !record.active && record.pendingToken === token && record.pendingUntil > Date.now()) return { pending: true };
    requireShare(record?.kind === 'share' && record.active === true && record.token === token, unavailable);
    if (record.audience === 'friend' || record.audience === 'group') {
      const chat = await chatFromWeChat(event.chatCloudId);
      requireShare(chat?.audience === record.audience && chat.roomKey === record.roomKey, unavailable);
      // Recheck after resolving the proof so a concurrent revocation wins over this read.
      record = await find(shareId);
      requireShare(record?.active === true && record.token === token, unavailable);
    } else if (record.audience !== 'card') {
      requireShare(record.recipient === owner, unavailable);
    }
    const entry = { title: record.title, content: record.content, date: record.date };
    if (record.audience === 'card') {
      return record.photos?.length ? { entry, canForward: true, photos: record.photos } : { entry, canForward: true };
    }
    return { entry };
  }

  const { entryId } = event;
  requireShare(typeof entryId === 'string' && /^[a-zA-Z0-9_-]{1,160}$/.test(entryId), '日记信息无效。');
  const id = key('entry-share', appId, owner, entryId);
  const current = await find(id);
  requireShare(!current || (current.kind === 'share' && current.owner === owner), '分享暂不可用。');
  if (event.action === 'status') return { share: describe(id, current) };
  if (event.action === 'prepareCard') {
    const share = describe(id, current);
    if (share.active) return { share, link: share.audience === 'card' ? { shareId: id, token: share.token } : undefined };
    const pending = Boolean(current?.pendingToken && current.pendingUntil > Date.now());
    return { share, pending, link: { shareId: id, token: pending ? current.pendingToken : randomBytes(16).toString('hex') } };
  }
  if (event.action === 'reserveCard') {
    const { cardToken, revision } = event;
    requireShare(typeof cardToken === 'string' && /^[a-f0-9]{32}$/.test(cardToken), '日记卡片无效。');
    if (current?.active && current.audience === 'card' && current.token === cardToken) return { share: describe(id, current) };
    if (current?.pendingToken === cardToken && (revision === current.revision || revision === current.revision - 1)) {
      return { share: describe(id, current) };
    }
    requireShare(!current?.active && revision === (current?.revision ?? 0) &&
      (!current?.pendingToken || current.pendingUntil <= Date.now()), '这篇日记的分享已变动，请重新打开。');
    return { share: await change(id, current, {
      kind: 'share', owner, active: false, ...clearedPhotoUpload, pendingToken: cardToken, pendingUntil: Date.now() + pendingLifetime
    }) };
  }
  const { title, content, date } = event;
  const stagedCard = event.action === 'publishCard' && event.photoUploadId !== undefined;
  const sameUpload = typeof event.photoUploadId === 'string' && Boolean(event.photoUploadId) && current?.photoUploadId === event.photoUploadId;
  const photos = event.action === 'publishCard' && !stagedCard ? readPhotos(event.photos) : [];
  const samePublish = event.action === 'publishChat' || (event.action === 'publishCard' && current?.audience === 'card');
  const recoveredPublish = samePublish && current?.active && event.revision === current.revision - 1 &&
    title === current.title && content === current.content && date === current.date &&
    (event.action !== 'publishCard' || ((!event.cardToken || current.token === event.cardToken) &&
      (stagedCard ? sameUpload : JSON.stringify(photos) === JSON.stringify(current.photos ?? []))));
  requireShare(event.revision === (current?.revision ?? 0) || recoveredPublish, '分享状态已变动，请刷新后重试。');
  if (event.action !== 'revoke' && !recoveredPublish) {
    requireShare((current?.pendingToken || '') === (event.cardToken || ''), '这张卡片已变动，请重新打开日记。');
  }

  const record = { kind: 'share', owner };
  if (event.action === 'stageCardPhotos') return stageCardPhotos(id, current, owner, event);
  if (event.action === 'discardCardPhotos') {
    if (!current?.active && sameUpload) {
      await shares.where({ _id: id, revision: current.revision, photoUploadId: current.photoUploadId, active: false })
        .update({ data: clearedPhotoUpload });
    }
    return {};
  }
  if (event.action === 'revoke') {
    return { share: await change(id, current, {
      ...record, ...clearedPhotoUpload, ...clearedPendingCard, active: false, token: '', audience: '', roomKey: '', recipient: '', codeEnd: '',
      title: '', content: '', date: '', photos: []
    }) };
  }

  if (event.action === 'publishCard') {
    if (recoveredPublish) return { share: describe(id, current) };
    requireShare(!current?.active, '这篇日记已有分享，请先撤回原分享。');
    if (stagedCard) {
      requireShare(sameUpload && current.photoUploadSize > 0 && current.photoUploadSize === event.photoUploadSize,
        '照片还没有传完，请重新生成卡片。');
    }
    const images = stagedCard ? readPhotos(current.photoUploadData.split('.')) : photos;
    requireShare(validDiary(title, content, date, images.length > 0), '请分享一篇有正文或照片的已保存日记。');
    return { share: await change(id, current, {
      ...record, ...clearedPhotoUpload, ...clearedPendingCard, photoUploadId: stagedCard ? event.photoUploadId : '',
      active: true, audience: 'card', token: current?.pendingToken || randomBytes(16).toString('hex'),
      roomKey: '', recipient: '', codeEnd: '', title, content, date, photos: images
    }) };
  }

  if (event.action === 'publishChat') {
    const { audience, chatCloudId } = event;
    requireShare(audience === 'friend' || audience === 'group', '请先选择分享范围。');
    const chat = await chatFromWeChat(chatCloudId);
    requireShare(chat?.audience === audience, audience === 'friend' ? '请返回并选择一位微信好友的单聊。' : '请返回并选择一个微信群。');
    if (current?.active) {
      requireShare(current.audience === audience && current.roomKey === chat.roomKey, '当前分享已绑定另一会话，请撤回后再更换。');
      return { share: describe(id, current) };
    }
    requireShare(validDiary(title, content, date), '请分享一篇已保存且有正文的日记。');
    return { share: await change(id, current, {
      ...record, ...clearedPhotoUpload, ...chat, active: true, token: randomBytes(16).toString('hex'), recipient: '', codeEnd: '',
      title, content, date
    }) };
  }

  requireShare(event.action === 'publish', '不支持的分享操作。');
  requireShare(!current?.active, '这篇日记已有分享，请先撤回原分享。');
  const { code } = event;
  requireShare(typeof code === 'string' && /^[A-F0-9]{20}$/.test(code), '请确认好友的查看码。');
  requireShare(validDiary(title, content, date), '请分享一篇已保存且有正文的日记。');
  const target = await find(key('code-record', appId, code));
  requireShare(target?.kind === 'code' && /^[a-zA-Z0-9_-]{1,128}$/.test(target.owner), '查看码无效，请向好友核对。');
  requireShare(target.owner !== owner, '请填写好友的查看码。');
  return { share: await change(id, current, {
    ...record, ...clearedPhotoUpload, active: true, audience: '', roomKey: '', recipient: target.owner, codeEnd: code.slice(-4), token: randomBytes(16).toString('hex'),
    title, content, date
  }) };
}

function validDiary(title, content, date, hasPhotos = false) {
  return typeof title === 'string' && title.length <= 160 && typeof content === 'string' && (content.trim() || hasPhotos) &&
    content.length <= 60000 && typeof date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(date);
}

function readPhotos(value) {
  if (value === undefined) return [];
  requireShare(Array.isArray(value) && value.length <= 9, '最多可分享 9 张照片。');
  let remaining = photoBudget;
  for (const photo of value) {
    requireShare(typeof photo === 'string' && photo.length >= 24 && photo.length <= remaining && photo.length % 4 === 0 &&
      /^\/9j\/[A-Za-z0-9+/]*={0,2}$/.test(photo), '分享照片无效或太大，请重新生成。');
    remaining -= photo.length;
  }
  return value;
}

exports.main = async (event = {}) => {
  const { OPENID, APPID } = cloud.getWXContext();
  if (!appId || APPID !== appId || typeof OPENID !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(OPENID)) {
    return { ok: false, message: '请在小抄日记内打开分享。' };
  }
  try {
    return { ok: true, ...await dispatch(event, OPENID) };
  } catch (error) {
    if (error instanceof ShareError) return { ok: false, message: error.message, unavailable: error.message === unavailable };
    return { ok: false, message: '分享暂时无法连接，请稍后重试。' };
  }
};
