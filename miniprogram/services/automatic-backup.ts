import {
  backupRevision, cloudBackupConfigured, cloudBackupRevision, CloudBackupError, createCloudBackup,
  latestCloudBackup, prunePreviousBackup, restoreCloudBackup
} from './cloud-backup';
import type { CloudBackupSummary } from './cloud-backup';
import { repository } from './repository';
import { localDate } from '../utils/domain';

interface Preferences {
  enabled: boolean;
  expectedBackupId?: string | null;
  revision?: string;
  lastAutomaticDay?: string;
}

const SETTINGS_KEY = 'xiaochao.automatic-backup.v1';
const CLOUD_CHANGED = '云端备份已更新，自动备份已暂停。核对记录后可手动备份。';
const AUTO_FAILED = '自动备份未完成，可手动重试。';
let automaticTask: Promise<void> | null = null;
let manualActive = false;
let note = '';

function preferences(): Preferences {
  const stored = wx.getStorageSync(SETTINGS_KEY) as Preferences | '';
  return stored || { enabled: false };
}

function rememberBackup(backupId: string, revision: string): void {
  try {
    wx.setStorageSync(SETTINGS_KEY, { ...preferences(), expectedBackupId: backupId, revision });
  } catch {
    // Publishing to the cloud already succeeded.
  }
}

export function automaticBackupEnabled(): boolean {
  try {
    return preferences().enabled === true;
  } catch {
    return false;
  }
}

export function automaticBackupNote(): string {
  return note;
}

export function setAutomaticBackup(enabled: boolean, knownBackup?: CloudBackupSummary | null): void {
  const current = preferences();
  if (enabled && current.expectedBackupId === undefined && knownBackup !== undefined) {
    current.expectedBackupId = knownBackup?.backupId ?? null;
  }
  wx.setStorageSync(SETTINGS_KEY, { ...current, enabled });
  note = '';
}

function cleanPrevious(backup: CloudBackupSummary): void {
  void prunePreviousBackup(backup).catch(() => {});
}

async function attemptAutomaticBackup(now?: Date): Promise<void> {
  const initial = preferences();
  if (!initial.enabled || !cloudBackupConfigured() || localDate(now) <= (initial.lastAutomaticDay ?? '')) return;
  const beforeCheck = repository.backupRecords();
  if (!beforeCheck.entries.length && !beforeCheck.tasks.length) return;
  if (backupRevision(beforeCheck) === initial.revision) return;

  const network = await wx.getNetworkType().catch(() => null);
  if (!network || network.networkType === 'none' || !automaticBackupEnabled()) return;

  const previous = await latestCloudBackup();
  const expectedId = preferences().expectedBackupId;
  const previousId = previous?.backupId ?? null;
  if (expectedId !== undefined && previousId !== expectedId) {
    note = CLOUD_CHANGED;
    return;
  }

  // Older app versions did not store the last successful upload on this device.
  const previousRevision = previous && initial.revision === undefined
    ? await cloudBackupRevision(previous) : initial.revision;

  const records = repository.backupRecords();
  const revision = backupRevision(records);
  if (previous && previousRevision === revision) {
    rememberBackup(previous.backupId, revision);
    note = '';
    return;
  }
  if (previous && expectedId === undefined) {
    note = CLOUD_CHANGED;
    return;
  }

  const current = preferences();
  const day = localDate(now);
  if (!current.enabled || day <= (current.lastAutomaticDay ?? '') || (!records.entries.length && !records.tasks.length)) return;
  wx.setStorageSync(SETTINGS_KEY, { ...current, lastAutomaticDay: day });
  const backup = await createCloudBackup(previous, records, automaticBackupEnabled);
  rememberBackup(backup.backupId, revision);
  cleanPrevious(backup);
  note = '';
}

export function checkAutomaticBackup(now?: Date): Promise<void> {
  if (automaticTask) return automaticTask;
  if (manualActive || !automaticBackupEnabled()) return Promise.resolve();
  automaticTask = attemptAutomaticBackup(now).catch(error => {
    if (automaticBackupEnabled()) {
      note = error instanceof CloudBackupError ? error.message : AUTO_FAILED;
    }
  }).finally(() => { automaticTask = null; });
  return automaticTask;
}

export function ongoingAutomaticBackup(): Promise<void> | null {
  return automaticTask;
}

async function runManualTransfer<T>(transfer: () => Promise<T>): Promise<T> {
  if (manualActive) throw new CloudBackupError('正在处理云备份，请稍候。');
  manualActive = true;
  try {
    await automaticTask;
    return await transfer();
  } finally {
    manualActive = false;
  }
}

export function manualCloudBackup(previous: CloudBackupSummary | null): Promise<CloudBackupSummary> {
  const hadAutomatic = Boolean(automaticTask);
  return runManualTransfer(async () => {
    const currentPrevious = hadAutomatic ? await latestCloudBackup() : previous;
    const records = repository.backupRecords();
    const backup = await createCloudBackup(currentPrevious, records);
    rememberBackup(backup.backupId, backupRevision(records));
    cleanPrevious(backup);
    note = '';
    return backup;
  });
}

export function manualCloudRestore(backup: CloudBackupSummary): ReturnType<typeof restoreCloudBackup> {
  return runManualTransfer(() => restoreCloudBackup(backup));
}
