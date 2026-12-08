import type { Attachment, Entry, Task } from '../types/models';
import { purgeExpired } from '../utils/domain';
import { cloudClient } from './cloud';
import { discardPhoto, keepPhoto, photoExtension } from './photos';
import { repository } from './repository';

type CloudPhoto = Omit<Attachment, 'filePath' | 'cloudFileId'> & { cloudFileId: string };
type CloudEntry = Omit<Entry, 'userId' | 'syncStatus' | 'attachments'> & { attachments: CloudPhoto[] };
type CloudTask = Omit<Task, 'userId' | 'syncStatus'>;
type RecordPart = ({ kind: 'entry'; record: CloudEntry } | { kind: 'task'; record: CloudTask })[];
type BackupRecords = ReturnType<typeof repository.backupRecords>;
type RecordVersion = Pick<Entry | Task, 'id' | 'version' | 'updatedAt' | 'deletedAt'>;

export interface CloudBackupSummary {
  backupId: string;
  partCount: number;
  entryCount: number;
  taskCount: number;
  photoCount: number;
  missingPhotos: number;
  createdAt: number;
  previousId: string | null;
  previousParts: number;
}

const PART_SIZE = 5;

export class CloudBackupError extends Error {}

export { cloudConfigured as cloudBackupConfigured } from './cloud';

async function callBackup<T>(action: string, args: Record<string, unknown> = {}): Promise<T> {
  const client = cloudClient();
  const { result } = await client.callFunction({
    name: 'diaryBackup',
    data: { action, ...args }
  });
  if (typeof result !== 'object' || result?.ok !== true) {
    throw new CloudBackupError(typeof result === 'object' && typeof result?.message === 'string'
      ? result.message : '云备份服务暂不可用');
  }
  return result as T;
}

export async function latestCloudBackup(): Promise<CloudBackupSummary | null> {
  return (await callBackup<{ backup: CloudBackupSummary | null }>('status')).backup;
}

export function backupRevision(records: { entries: RecordVersion[]; tasks: RecordVersion[] }): string {
  const versions = (items: RecordVersion[]) => [...items]
    .sort((a, b) => a.id.localeCompare(b.id))
    .map(({ id, version, updatedAt, deletedAt }) => [id, version, updatedAt, deletedAt]);
  return JSON.stringify([versions(records.entries), versions(records.tasks)]);
}

export async function cloudBackupRevision(backup: CloudBackupSummary): Promise<string> {
  const entries: RecordVersion[] = [];
  const tasks: RecordVersion[] = [];
  for (let partIndex = 0; partIndex < backup.partCount; partIndex++) {
    const { records } = await callBackup<{ records: RecordPart }>('readPart', { backupId: backup.backupId, partIndex });
    for (const item of records) {
      (item.kind === 'entry' ? entries : tasks).push(item.record);
    }
  }
  return backupRevision({ entries: purgeExpired(entries), tasks: purgeExpired(tasks) });
}

export async function createCloudBackup(
  previous: CloudBackupSummary | null,
  { entries, tasks }: BackupRecords = repository.backupRecords(),
  stillEnabled?: () => boolean
): Promise<CloudBackupSummary> {
  if (!entries.length && !tasks.length) throw new CloudBackupError('本机还没有可备份的记录');

  const client = cloudClient();
  const fs = wx.getFileSystemManager();
  function checkEnabled() {
    if (stillEnabled && !stillEnabled()) throw new CloudBackupError('自动备份已关闭');
  }
  checkEnabled();
  if (stillEnabled) {
    // Keep the preceding backup when a photo is inaccessible on this device.
    try {
      for (const entry of entries) {
        for (const photo of entry.attachments) fs.accessSync(photo.filePath);
      }
    } catch {
      throw new CloudBackupError('自动备份未完成，有照片暂时无法读取。');
    }
  }
  const { owner, backupId } = await callBackup<{ owner: string; backupId: string }>('begin');
  const records: RecordPart = [];
  let photoCount = 0;
  let missingPhotos = 0;
  let partIndex = 0;

  async function writePart() {
    if (!records.length) return;
    checkEnabled();
    await callBackup('writePart', { backupId, partIndex, records: records.splice(0) });
    partIndex += 1;
  }

  for (const entry of entries) {
    const { userId, syncStatus, attachments, ...content } = entry;
    const photos: CloudPhoto[] = [];
    for (const attachment of attachments) {
      const { filePath, cloudFileId, ...photo } = attachment;
      try {
        fs.accessSync(filePath);
      } catch {
        if (stillEnabled) throw new CloudBackupError('自动备份未完成，有照片暂时无法读取。');
        missingPhotos += 1;
        continue;
      }
      const extension = photoExtension(filePath);
      const cloudPath = `diary-backup/${owner}/${backupId}/${records.length}-${partIndex}-${photos.length}.${extension}`;
      checkEnabled();
      const result = await client.uploadFile({ cloudPath, filePath });
      photos.push({ ...photo, cloudFileId: result.fileID });
      photoCount += 1;
    }
    records.push({ kind: 'entry', record: { ...content, attachments: photos } });
    if (records.length === PART_SIZE) await writePart();
  }
  for (const task of tasks) {
    const { userId, syncStatus, ...record } = task;
    records.push({ kind: 'task', record });
    if (records.length === PART_SIZE) await writePart();
  }
  await writePart();
  checkEnabled();

  let backup: CloudBackupSummary;
  try {
    ({ backup } = await callBackup<{ backup: CloudBackupSummary }>('publish', {
      backupId, previousId: previous?.backupId || null, partCount: partIndex,
      entryCount: entries.length, taskCount: tasks.length, photoCount, missingPhotos
    }));
  } catch (error) {
    // A dropped response can arrive after the server has already committed the backup.
    const latest = await latestCloudBackup().catch(() => null);
    if (latest?.backupId !== backupId) throw error;
    backup = latest;
  }
  return backup;
}

export async function prunePreviousBackup(backup: CloudBackupSummary): Promise<void> {
  if (!backup.previousId) return;
  for (let partIndex = 0; partIndex < backup.previousParts; partIndex++) {
    await callBackup('prunePart', { backupId: backup.previousId, partIndex });
  }
}

export async function restoreCloudBackup(backup: CloudBackupSummary): Promise<{ entries: number; tasks: number }> {
  const current = repository.backupRecords();
  const existingEntries = new Set(current.entries.map(entry => entry.id));
  const existingTasks = new Set(current.tasks.map(task => task.id));
  const entries: Entry[] = [];
  const tasks: Task[] = [];
  const newPaths: string[] = [];
  const client = cloudClient();

  try {
    for (let partIndex = 0; partIndex < backup.partCount; partIndex++) {
      const { records } = await callBackup<{ records: RecordPart }>('readPart', {
        backupId: backup.backupId, partIndex
      });
      for (const item of records) {
        if (!purgeExpired([item.record]).length) continue;
        if (item.kind === 'entry') {
          const { attachments, ...record } = item.record;
          if (existingEntries.has(record.id)) continue;
          existingEntries.add(record.id);
          const photos: Attachment[] = [];
          for (const photo of attachments) {
            const { tempFilePath } = await client.downloadFile({ fileID: photo.cloudFileId });
            const filePath = keepPhoto(tempFilePath, photoExtension(photo.cloudFileId));
            newPaths.push(filePath);
            photos.push({ ...photo, filePath });
          }
          entries.push({ ...record, userId: 'local-owner', syncStatus: 'local', attachments: photos });
        } else {
          const record = item.record;
          if (existingTasks.has(record.id)) continue;
          existingTasks.add(record.id);
          const reminderStatus = record.reminderStatus === 'authorized' ? 'pending-authorization' : record.reminderStatus;
          tasks.push({ ...record, userId: 'local-owner', syncStatus: 'local', reminderStatus });
        }
      }
    }
    const active = await latestCloudBackup();
    if (active?.backupId !== backup.backupId) throw new CloudBackupError('云端备份已更新，请重新恢复');

    const local = new Set(repository.backupRecords().entries.map(entry => entry.id));
    const addedEntries = purgeExpired(entries).filter(entry => !local.has(entry.id));
    const usedPaths = new Set(addedEntries.flatMap(entry => entry.attachments.map(photo => photo.filePath)));
    const result = repository.mergeBackup(addedEntries, tasks);
    newPaths.filter(path => !usedPaths.has(path)).forEach(discardPhoto);
    return result;
  } catch (error) {
    newPaths.forEach(discardPhoto);
    throw error;
  }
}
