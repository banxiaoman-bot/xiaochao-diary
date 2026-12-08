const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../cloudfunctions/diaryShare/index.js'), 'utf8');
const appId = 'test-app';

function fixture() {
  const records = new Map();
  const rooms = new Map();
  let context;
  const collection = {
    where(query) {
      const matching = () => [...records.values()].filter(record => Object.entries(query).every(([key, value]) => record[key] === value));
      return {
        limit(count) { return { get: async () => ({ data: structuredClone(matching().slice(0, count)) }) }; },
        async update({ data }) {
          const rows = matching();
          for (const row of rows) Object.assign(row, data);
          return { stats: { updated: rows.length } };
        }
      };
    },
    async add({ data }) {
      if (records.has(data._id)) throw new Error('duplicate id');
      records.set(data._id, structuredClone(data));
    }
  };
  const cloud = {
    init() {}, getWXContext: () => context,
    async getOpenData({ list }) {
      return { list: list.map(cloudID => ({ cloudID, data: rooms.get(cloudID) })) };
    },
    database: () => ({ collection(name) { assert.equal(name, 'diaryShares'); return collection; } })
  };
  const sandbox = {
    exports: {}, process: { env: { ALLOWED_APPID: appId } },
    require: name => name === 'wx-server-sdk' ? cloud : require(name)
  };
  vm.runInNewContext(source, sandbox);
  return {
    records, rooms,
    async call(owner, event, callerApp = appId) {
      context = { OPENID: owner, APPID: callerApp };
      return structuredClone(await sandbox.exports.main(event));
    }
  };
}

const diary = { entryId: 'diary-1', title: '雨后的早晨', content: '今天去公园散步。\n在路上看见阳光。', date: '2026-12-07' };

test('安全分享卡片只限指定微信账号读取，忽略客户端伪造身份及附件字段', async () => {
  const { records, call } = fixture();
  const [first, again] = await Promise.all([call('friend-a', { action: 'myCode' }), call('friend-a', { action: 'myCode' })]);
  assert.match(first.code, /^[A-F0-9]{20}$/);
  assert.deepEqual(again, first);
  assert.notEqual((await call('friend-b', { action: 'myCode' })).code, first.code);
  assert.deepEqual(await call('author', { action: 'status', ...diary }), { ok: true, share: { active: false, revision: 0 } });
  const { share } = await call('author', {
    action: 'publish', code: first.code, revision: 0, ...diary,
    attachments: [{ cloudFileId: 'private-image' }], recipient: 'friend-b', owner: 'friend-b'
  });
  const readEvent = { action: 'read', shareId: share.shareId, token: share.token };
  assert.deepEqual(await call('friend-a', readEvent), {
    ok: true, entry: { title: diary.title, content: diary.content, date: diary.date }
  });
  const other = await call('friend-b', { ...readEvent, OPENID: 'friend-a' });
  assert.equal(other.ok, false);
  assert.equal(other.unavailable, true);
  assert.deepEqual(await call('author', readEvent), other);
  assert.deepEqual(await call('friend-a', { ...readEvent, token: '0'.repeat(32) }), other);
  assert.equal((await call('friend-a', readEvent, 'some-other-app')).ok, false);
  assert.equal((await call('', readEvent)).ok, false);
  assert.equal(records.get(share.shareId).attachments, undefined);
  assert.equal(records.get(share.shareId).owner, 'author');
  assert.equal(records.get(share.shareId).recipient, 'friend-a');
  assert.deepEqual(await call('friend-a', { action: 'status', ...diary }), { ok: true, share: { active: false, revision: 0 } });
});

test('撤回时清除云端文字并废止原卡片，之后重新分享使用新卡片', async () => {
  const { records, call } = fixture();
  const { code } = await call('friend', { action: 'myCode' });
  const { share } = await call('author', { action: 'publish', ...diary, code, revision: 0 });
  const read = token => call('friend', { action: 'read', shareId: share.shareId, token });
  const rejection = await call('friend', { action: 'revoke', entryId: diary.entryId, revision: share.revision });
  assert.equal(rejection.ok, false);
  assert.equal((await read(share.token)).ok, true);
  assert.deepEqual(await call('author', { action: 'revoke', entryId: diary.entryId, revision: share.revision }),
    { ok: true, share: { active: false, revision: 2 } });
  assert.equal(records.get(share.shareId).content, '');
  assert.equal(records.get(share.shareId).recipient, '');
  assert.equal((await read(share.token)).unavailable, true);
  assert.equal((await call('author', { action: 'publish', ...diary, code, revision: 0 })).ok, false);
  const reopened = await call('author', { action: 'publish', ...diary, code, revision: 2 });
  assert.notEqual(reopened.share.token, share.token);
  assert.equal((await read(share.token)).unavailable, true);
  assert.equal((await read(reopened.share.token)).ok, true);
});

test('查看码无效时保持私密，并发发布只产生一个有效版本', async () => {
  const { call } = fixture();
  const { code } = await call('friend', { action: 'myCode' });
  const ownCode = (await call('author', { action: 'myCode' })).code;
  for (const invalid of ['wrong', 'A'.repeat(20), ownCode]) {
    assert.equal((await call('author', { action: 'publish', ...diary, code: invalid, revision: 0 })).ok, false);
  }
  assert.equal((await call('author', { action: 'publish', ...diary, content: '', code, revision: 0 })).ok, false);
  const event = { action: 'publish', ...diary, code, revision: 0 };
  const results = await Promise.all([call('author', event), call('author', event)]);
  assert.equal(results.filter(result => result.ok).length, 1);
  const { share } = await call('author', { action: 'status', ...diary });
  assert.equal(share.revision, 1);
  assert.equal(share.active, true);
});

test('单聊分享只允许同一个经微信核验的单聊，拒绝错选群和伪造会话信息', async () => {
  const { call, rooms, records } = fixture();
  const openId = 'cloud-proof-author-in-private';
  const friend = 'cloud-proof-friend-in-original-private';
  const otherChat = 'cloud-proof-outsider-in-forwarded-private';
  const group = 'cloud-proof-author-in-group';
  const invalid = 'cloud-proof-from-another-app';
  const watermark = { appid: appId };
  rooms.set(openId, { chat_type: 1, open_single_roomid: 'original-private', watermark });
  rooms.set(friend, { chat_type: 1, open_single_roomid: 'original-private', watermark });
  rooms.set(otherChat, { chat_type: 1, open_single_roomid: 'forwarded-private', watermark });
  rooms.set(group, { chat_type: 3, opengid: 'original-private', watermark });
  rooms.set(invalid, { chat_type: 1, open_single_roomid: 'original-private', watermark: { appid: 'other' } });
  const publish = { action: 'publishChat', revision: 0, audience: 'friend', ...diary };
  assert.equal((await call('author', { ...publish, chatCloudId: group })).ok, false);
  assert.equal((await call('author', { ...publish, chatCloudId: { data: rooms.get(openId) } })).ok, false);
  const { share } = await call('author', { ...publish, chatCloudId: openId });
  assert.equal(share.audience, 'friend');
  assert.equal(share.roomKey, undefined);
  assert.equal(records.get(share.shareId).roomKey.includes('original-private'), false);
  const retry = await call('author', { ...publish, chatCloudId: openId });
  assert.deepEqual(retry, { ok: true, share });
  const read = { action: 'read', shareId: share.shareId, token: share.token };
  assert.equal((await call('friend', { ...read, chatCloudId: friend })).entry.content, diary.content);
  for (const chatCloudId of [otherChat, group, invalid, 'cloud-proof-expired', { data: rooms.get(friend) }]) {
    assert.equal((await call('outsider', { ...read, chatCloudId })).unavailable, true);
  }
});

test('群分享只允许原群成员打开，撤回和换群会使旧卡片失效', async () => {
  const { call, rooms } = fixture();
  const proof = (room, who) => {
    const id = `cloud-proof-${room}-${who}`;
    rooms.set(id, { chat_type: 3, opengid: room, group_openid: who, watermark: { appid: appId } });
    return id;
  };
  const publish = { action: 'publishChat', revision: 0, audience: 'group', ...diary };
  const { share } = await call('author', { ...publish, chatCloudId: proof('original-room', 'author') });
  const read = { action: 'read', shareId: share.shareId, token: share.token };
  for (const user of ['first', 'second']) {
    assert.equal((await call(user, { ...read, chatCloudId: proof('original-room', user) })).ok, true);
  }
  assert.equal((await call('outsider', { ...read, chatCloudId: proof('other-room', 'outsider') })).unavailable, true);
  assert.equal((await call('author', { ...publish, revision: 1, chatCloudId: proof('other-room', 'author') })).ok, false);
  assert.equal((await call('author', { action: 'revoke', entryId: diary.entryId, revision: share.revision })).ok, true);
  assert.equal((await call('first', { ...read, chatCloudId: proof('original-room', 'first') })).unavailable, true);
  const next = await call('author', { ...publish, revision: 2, chatCloudId: proof('other-room', 'author') });
  assert.notEqual(share.token, next.share.token);
  assert.equal((await call('outsider', { ...read, chatCloudId: proof('other-room', 'outsider') })).unavailable, true);
});

test('普通卡片可以跨账号转发，撤回后所有持卡人失去访问，重新分享换新卡片', async () => {
  const { call, records } = fixture();
  const publish = { action: 'publishCard', revision: 0, ...diary, attachments: ['本机照片'], recipient: 'friend' };
  const { share } = await call('author', publish);
  assert.equal(share.audience, 'card');
  const { share: prepared } = await call('author', { action: 'prepareCard', entryId: diary.entryId, title: '本机后来改的标题' });
  assert.equal(prepared.title, diary.title);
  assert.equal(prepared.content, undefined);
  const read = { action: 'read', shareId: share.shareId, token: share.token };
  for (const user of ['friend', 'forwarded-recipient']) {
    const result = await call(user, read);
    assert.deepEqual(result, { ok: true, entry: { title: diary.title, content: diary.content, date: diary.date }, canForward: true });
  }
  assert.equal((await call('outsider', { ...read, token: '0'.repeat(32) })).unavailable, true);
  assert.equal((await call('friend', { action: 'revoke', entryId: diary.entryId, revision: share.revision })).ok, false);
  assert.deepEqual(await call('author', publish), { ok: true, share });
  assert.equal(records.get(share.shareId).attachments, undefined);
  assert.equal((await call('author', { action: 'revoke', entryId: diary.entryId, revision: share.revision })).ok, true);
  assert.equal(records.get(share.shareId).content, '');
  for (const user of ['friend', 'forwarded-recipient']) {
    assert.equal((await call(user, read)).unavailable, true);
  }
  const next = await call('author', { ...publish, revision: 2 });
  assert.notEqual(next.share.token, share.token);
  assert.equal((await call('friend', read)).unavailable, true);
});

test('普通卡片不能直接扩大已有受限卡片的范围', async () => {
  const { call } = fixture();
  const { code } = await call('friend', { action: 'myCode' });
  const { share } = await call('author', { action: 'publish', code, revision: 0, ...diary });
  for (const revision of [0, 1]) {
    assert.equal((await call('author', { action: 'publishCard', revision, ...diary })).ok, false);
  }
  assert.equal((await call('outsider', { action: 'read', shareId: share.shareId, token: share.token })).unavailable, true);
});

test('分享照片和文字用同一张卡，撤回时一起失效并清除分享副本', async () => {
  const { call, records } = fixture();
  const photo = '/9j/' + 'A'.repeat(20);
  const event = { action: 'publishCard', revision: 0, ...diary };
  for (const photos of [[photo, { filePath: '/local/photo.jpg' }], Array(10).fill(photo), ['/9j/' + 'A'.repeat(580000)]]) {
    assert.equal((await call('author', { ...event, photos })).ok, false);
  }
  const photos = [photo, photo];
  const { share } = await call('author', { ...event, photos });
  assert.equal(share.photoCount, 2);
  assert.equal(share.photos, undefined);
  const read = { action: 'read', shareId: share.shareId, token: share.token };
  assert.deepEqual((await call('friend', read)).photos, photos);
  assert.deepEqual((await call('forwarded-recipient', read)).photos, photos);
  assert.equal((await call('friend', { ...read, token: '0'.repeat(32) })).photos, undefined);
  assert.equal((await call('author', { ...event, photos: [photo] })).ok, false);
  assert.equal((await call('author', { action: 'revoke', entryId: diary.entryId, revision: share.revision })).ok, true);
  assert.equal(records.get(share.shareId).photos.length, 0);
  assert.equal((await call('forwarded-recipient', read)).unavailable, true);
  assert.equal((await call('forwarded-recipient', read)).photos, undefined);
});

test('照片分段暂存按作者和顺序校验，上传完成才生成卡片', async () => {
  const { call, records } = fixture();
  const first = '/9j/' + 'A'.repeat(95996);
  const second = '/9j/' + 'B'.repeat(20);
  const packed = `${first}.${second}`;
  const entryId = diary.entryId;
  const stage = (offset, chunk, photoUploadId = 'photos-first', revision = 0) => ({
    action: 'stageCardPhotos', entryId, revision, photoUploadId, offset, chunk
  });
  const firstPart = stage(0, packed.slice(0, 48000));
  const finish = { action: 'publishCard', revision: 0, photoUploadId: firstPart.photoUploadId,
    photoUploadSize: packed.length, ...diary };
  assert.equal((await call('author', stage(0, packed.slice(0, 48001)))).ok, false);
  assert.equal((await call('author', firstPart)).nextOffset, 48000);
  assert.equal((await call('author', firstPart)).nextOffset, 48000);
  assert.equal((await call('author', stage(49000, packed.slice(49000, 51000)))).ok, false);
  assert.equal((await call('author', finish)).ok, false);
  assert.equal((await call('outsider', stage(48000, packed.slice(48000, 96000)))).ok, false);
  assert.equal((await call('outsider', finish)).ok, false);
  assert.deepEqual((await call('author', { action: 'status', entryId })).share, { active: false, revision: 0 });
  assert.equal((await call('author', stage(48000, packed.slice(48000, 96000)))).nextOffset, 96000);
  assert.equal((await call('author', stage(96000, packed.slice(96000)))).nextOffset, packed.length);
  const { share } = await call('author', finish);
  assert.equal(share.photoCount, 2);
  assert.deepEqual((await call('author', finish)).share, share);
  assert.equal(records.get(share.shareId).photoUploadData, '');
  const read = { action: 'read', shareId: share.shareId, token: share.token };
  assert.deepEqual((await call('outsider', read)).photos, [first, second]);
  assert.equal((await call('author', { action: 'revoke', revision: 1, entryId })).ok, true);
  assert.equal((await call('author', stage(0, packed.slice(0, 48000), 'photos-retry', 2))).ok, true);
  assert.equal((await call('author', { action: 'discardCardPhotos', entryId, revision: 2, photoUploadId: 'photos-retry' })).ok, true);
  assert.equal(records.get(share.shareId).photoUploadData, '');
  assert.equal((await call('author', stage(48000, packed.slice(48000, 96000), 'photos-retry', 2))).ok, false);
  assert.equal((await call('outsider', read)).unavailable, true);
});

test('一次点击可先发出固定卡片，照片完成后原卡片变为可读', async () => {
  const { call, records } = fixture();
  const { link, share: initial } = await call('author', { action: 'prepareCard', entryId: diary.entryId });
  assert.equal(initial.active, false);
  assert.equal(records.size, 0);
  const reserve = { action: 'reserveCard', entryId: diary.entryId, revision: initial.revision, cardToken: link.token };
  const { share } = await call('author', reserve);
  assert.deepEqual((await call('author', reserve)).share, share);
  const read = { action: 'read', ...link };
  assert.deepEqual(await call('friend', read), { ok: true, pending: true });
  assert.equal((await call('friend', { ...read, token: '0'.repeat(32) })).unavailable, true);
  const photo = '/9j/' + 'A'.repeat(20);
  const part = { action: 'stageCardPhotos', entryId: diary.entryId, photoUploadId: 'some-photos', offset: 0, chunk: photo, revision: share.revision };
  assert.equal((await call('author', part)).ok, false);
  assert.equal((await call('author', { ...part, cardToken: link.token })).ok, true);
  const publish = { ...diary, action: 'publishCard', cardToken: link.token, revision: share.revision,
    photoUploadId: part.photoUploadId, photoUploadSize: photo.length };
  const { share: published } = await call('author', publish);
  assert.equal(published.token, link.token);
  assert.equal((await call('friend', read)).entry.content, diary.content);
  assert.deepEqual((await call('friend', read)).photos, [photo]);
  assert.equal((await call('author', { action: 'revoke', entryId: diary.entryId, revision: published.revision })).ok, true);
  assert.equal((await call('friend', read)).unavailable, true);
});

test('已撤回的准备中卡片无法被迟到的上传或发布激活', async () => {
  const { call } = fixture();
  const { link } = await call('author', { action: 'prepareCard', entryId: diary.entryId });
  const reserve = { action: 'reserveCard', entryId: diary.entryId, revision: 0, cardToken: link.token };
  const { share } = await call('author', reserve);
  assert.equal((await call('author', { action: 'revoke', entryId: diary.entryId, revision: share.revision })).ok, true);
  assert.equal((await call('author', reserve)).ok, false);
  assert.equal((await call('author', { action: 'publishCard', ...diary, cardToken: link.token, revision: share.revision })).ok, false);
  assert.equal((await call('friend', { action: 'read', ...link })).unavailable, true);
});
