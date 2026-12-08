const crypto = require('node:crypto');
const cloud = require('wx-server-sdk');

cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });
const db = cloud.database();
const backups = db.collection('diaryBackups');
const PART_SIZE = 5;
const TOKEN = /^[a-f0-9]{32}$/;

class BackupError extends Error {}

function requireValue(condition, message = '云备份参数异常') {
  if (!condition) throw new BackupError(message);
}

function key(owner, backupId, partIndex) {
  return crypto.createHash('sha256').update(JSON.stringify([owner, backupId, partIndex])).digest('hex').slice(0, 32);
}

async function findDocument(id) {
  const result = await backups.where({ _id: id }).limit(1).get();
  return result.data[0] || null;
}

function summary(head) {
  if (!head) return null;
  const { backupId, partCount, entryCount, taskCount, photoCount, missingPhotos, createdAt, previousId, previousParts } = head;
  return { backupId, partCount, entryCount, taskCount, photoCount, missingPhotos, createdAt, previousId, previousParts };
}

function photoIds(records, owner, backupId, environment) {
  const prefix = 'diary-backup/' + owner + '/' + backupId + '/';
  const ids = [];
  for (const item of records) {
    requireValue(item && (item.kind === 'entry' || item.kind === 'task') && typeof item.record?.id === 'string');
    if (item.kind !== 'entry') continue;
    const attachments = item.record.attachments;
    requireValue(Array.isArray(attachments) && attachments.length <= 9);
    for (const attachment of attachments) {
      const fileId = attachment?.cloudFileId;
      const match = typeof fileId === 'string' && /^cloud:\/\/([a-zA-Z0-9_-]+)(?:\.[a-zA-Z0-9_-]+)?\/(.+)$/.exec(fileId);
      const path = match && match[2];
      requireValue(path && path.startsWith(prefix) && /^\d+-\d+-\d+\.(jpe?g|png|gif|webp|bmp|heic|heif|avif)$/.test(path.slice(prefix.length)));
      if (environment) requireValue(match[1] === environment);
      ids.push(fileId);
    }
  }
  return ids;
}

async function dispatch(owner, environment, event) {
  const { action, backupId, partIndex } = event;
  const headId = key(owner, 'head', 0);
  if (action === 'status') return { backup: summary(await findDocument(headId)) };
  if (action === 'begin') return { owner, backupId: crypto.randomBytes(16).toString('hex') };

  requireValue(typeof backupId === 'string' && TOKEN.test(backupId));
  if (action === 'writePart' || action === 'readPart' || action === 'prunePart') {
    requireValue(Number.isInteger(partIndex) && partIndex >= 0 && partIndex < 10000);
  }
  if (action === 'writePart') {
    const { records } = event;
    requireValue(Array.isArray(records) && records.length > 0 && records.length <= PART_SIZE);
    photoIds(records, owner, backupId, environment);
    // An immutable part makes retries safe and keeps published snapshots stable.
    const id = key(owner, backupId, partIndex);
    const existing = await findDocument(id);
    if (existing) {
      requireValue(JSON.stringify(existing.records) === JSON.stringify(records), '备份分段已写入，请重新备份');
    } else {
      await backups.add({ data: { _id: id, owner, backupId, partIndex, records } });
    }
    return {};
  }
  if (action === 'publish') {
    const { previousId, partCount, entryCount, taskCount, photoCount, missingPhotos } = event;
    requireValue([partCount, entryCount, taskCount, photoCount, missingPhotos].every(value => Number.isSafeInteger(value) && value >= 0));
    requireValue(partCount === Math.ceil((entryCount + taskCount) / PART_SIZE) && partCount > 0 && partCount <= 10000);
    const previous = await findDocument(headId);
    if (previous?.backupId === backupId) return { backup: summary(previous) };
    requireValue((previous?.backupId || null) === previousId, '云端已有更新，请刷新后再备份');
    const parts = await backups.where({ owner, backupId, partIndex: db.command.lt(partCount) }).count();
    requireValue(parts.total === partCount, '备份尚未传完，请重试');

    const data = {
      owner, backupId, partCount, entryCount, taskCount, photoCount, missingPhotos,
      createdAt: Date.now(), previousId, previousParts: previous?.partCount || 0
    };
    if (previous) {
      const result = await backups.where({ _id: headId, backupId: previousId }).update({ data });
      requireValue(result.stats.updated === 1, '云端已有更新，请刷新后再备份');
    } else {
      await backups.add({ data: { _id: headId, ...data } });
    }
    return { backup: summary(data) };
  }

  const head = await findDocument(headId);
  if (action === 'readPart') {
    requireValue(head?.backupId === backupId, '云端备份已更新，请重新恢复');
    requireValue(partIndex < head.partCount);
    const part = await findDocument(key(owner, backupId, partIndex));
    requireValue(part?.owner === owner, '云端备份不完整，请重试');
    return { records: part.records };
  }
  if (action === 'prunePart') {
    // Only the verified predecessor of the active backup is eligible.
    if (head?.previousId !== backupId || partIndex >= head.previousParts) return {};
    const id = key(owner, backupId, partIndex);
    const part = await findDocument(id);
    if (!part) return {};
    const fileList = photoIds(part.records, owner, backupId, environment);
    if (fileList.length) {
      // Delete only paths in this owner's former snapshot.
      if (!environment) return {};
      const result = await cloud.deleteFile({ fileList: [...new Set(fileList)] });
      if (result.fileList.some(file => file.status !== 0 && file.status !== -503003)) return {};
    }
    await backups.doc(id).remove();
    return {};
  }
  throw new BackupError('不支持的云备份操作');
}

exports.main = async event => {
  const { OPENID, ENV } = cloud.getWXContext();
  if (!OPENID || !/^[a-zA-Z0-9_-]+$/.test(OPENID)) return { ok: false, message: '无法确认当前微信账号' };
  try {
    return { ok: true, ...await dispatch(OPENID, ENV || process.env.TCB_ENV || '', event || {}) };
  } catch (error) {
    if (error instanceof BackupError) return { ok: false, message: error.message };
    throw error;
  }
};
