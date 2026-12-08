import type { Entry, RepeatRule, Task, TaskStatus, WechatPlanReminder, WechatReminderConsentIssue } from '../types/models';
import {
  canSkipOccurrence, createId, isOverdueSinglePlan, isSkippedSinglePlan, localDate, localTime,
  nextRepeatDate, purgeExpired, taskSchedule, taskSeriesKey, tomorrowDate
} from '../utils/domain';
import { discardPhoto, isManagedAvatar, isManagedPhoto } from './photos';

const ENTRY_KEY = 'xiaochao.entries.v1';
const TASK_KEY = 'xiaochao.tasks.v1';
const SLOT_KEY = 'xiaochao.active-storage.v1';
const PROFILE_NAME_KEY = 'xiaochao.profile-name.v1';
const PROFILE_AVATAR_KEY = 'xiaochao.profile-avatar.v1';
const USER_ID = 'local-owner';

function activeSlot(): '' | '.restore' {
  return wx.getStorageSync(SLOT_KEY) === '.restore' ? '.restore' : '';
}

function readStoredArray<T extends { deletedAt: number | null }>(key: string): T[] {
  const stored: unknown = wx.getStorageSync(key);
  if (stored === '' || stored === undefined || stored === null) return [];
  if (!Array.isArray(stored)) throw new Error('本机记录格式异常');
  return stored as T[];
}

function readRecords<T extends { deletedAt: number | null }>(key: string): T[] {
  return purgeExpired(readStoredArray<T>(key));
}

function read<T extends { deletedAt: number | null }>(key: string): T[] {
  try {
    return readRecords<T>(key + activeSlot());
  } catch {
    return [];
  }
}

function write<T>(key: string, items: T[]): void {
  wx.setStorageSync(key + activeSlot(), items);
}

function discardUnusedPhotos(candidates: string[], remainingEntries: Entry[]): void {
  if (!candidates.length) return;
  const used = new Set(remainingEntries.flatMap(entry => entry.attachments?.map(item => item.filePath) ?? []));
  for (const path of new Set(candidates)) {
    if (isManagedPhoto(path) && !used.has(path)) discardPhoto(path);
  }
}

function readEntries(strict = false): Entry[] {
  const key = ENTRY_KEY + activeSlot();
  let entries: Entry[];
  let expiredPaths: string[] = [];
  try {
    const raw = readStoredArray<Entry>(key);
    entries = purgeExpired(raw);
    if (entries.length < raw.length) {
      const kept = new Set(entries.map(entry => entry.id));
      expiredPaths = raw
        .filter(entry => !kept.has(entry.id))
        .flatMap(entry => entry.attachments?.map(item => item.filePath) ?? []);
    }
  } catch (error) {
    if (strict) throw error;
    return [];
  }
  let restoredIds = false;
  for (const entry of entries) {
    if (entry.id) continue;
    entry.id = createId('record');
    restoredIds = true;
  }
  if (restoredIds) write(ENTRY_KEY, entries);
  if (expiredPaths.length) {
    try {
      discardUnusedPhotos(expiredPaths, entries);
    } catch {
      // Best-effort cleanup for expired entry photos.
    }
  }
  return entries;
}

function dropInactiveSlot(slot: string): void {
  try {
    wx.removeStorageSync(ENTRY_KEY + slot);
    wx.removeStorageSync(TASK_KEY + slot);
  } catch {
    // An inactive slot is never read as live data.
  }
}

function baseRecord() {
  return {
    id: createId('record'),
    userId: USER_ID,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    deletedAt: null,
    syncStatus: 'local' as const,
    version: 1,
    clientRequestId: createId('request')
  };
}

function buildEntry(input: Partial<Entry>, previous?: Entry): Entry {
  const record = baseRecord();
  return {
    ...record,
    title: '', content: '', mood: '😊', tags: [], entryDate: localDate(), visibility: 'private',
    sharedWith: [], attachments: [], isDraft: true,
    ...previous, ...input,
    id: previous?.id || input.id || record.id,
    userId: USER_ID,
    updatedAt: Date.now(),
    syncStatus: 'local',
    version: (previous?.version || 0) + 1,
    clientRequestId: previous?.clientRequestId || input.clientRequestId || createId('entry-request')
  };
}

function buildTask(input: Partial<Task>, previous?: Task): Task {
  return {
    ...baseRecord(), title: '', note: '', taskDate: localDate(), dueAt: null, remindAt: null,
    reminderStatus: 'unset', priority: 'normal', status: 'pending', repeatRule: 'none' as RepeatRule,
    repeatEndAt: null, completedAt: null,
    ...previous, ...input,
    userId: USER_ID, updatedAt: Date.now(), syncStatus: 'local',
    version: (previous?.version || 0) + 1,
    clientRequestId: previous?.clientRequestId || input.clientRequestId || createId('task-request')
  };
}

function appendRepeatOccurrence(items: Task[], task: Task, nextDate: string): boolean {
  const repeatSeriesId = taskSeriesKey(task);
  const nextId = `repeat-${repeatSeriesId}-${nextDate}`;
  const time = task.dueAt ? localTime(task.dueAt) : '';
  const schedule = taskSchedule(nextDate, time, task.timePeriod);
  const nextStart = schedule.dueAt ?? new Date(`${nextDate}T00:00:00`).getTime();
  if (task.repeatEndAt && nextStart > task.repeatEndAt) return false;
  if (items.some(item => item.id === nextId || (item.taskDate === nextDate && taskSeriesKey(item) === repeatSeriesId))) {
    return false;
  }
  items.push(buildTask({
    ...schedule, id: nextId, clientRequestId: nextId, repeatSeriesId,
    title: task.title, note: task.note, priority: task.priority, repeatRule: task.repeatRule,
    repeatEndAt: task.repeatEndAt
  }));
  return true;
}

function updateTaskStatus(id: string, status: TaskStatus, canSkip = canSkipOccurrence): boolean {
  const key = TASK_KEY + activeSlot();
  const items = readRecords<Task>(key);
  const index = items.findIndex(item => item.id === id && !item.deletedAt);
  if (index < 0) return false;
  const task = items[index];
  const now = new Date();
  if (task.status === status || task.status === 'skipped') return false;
  if (status === 'skipped' && !canSkip(task, now)) return false;

  const nextDate = status !== 'pending' && !task.repeatAdvanced && task.taskDate
    ? nextRepeatDate(task.taskDate, task.repeatRule ?? 'none', localDate(now)) : null;
  if (nextDate) appendRepeatOccurrence(items, task, nextDate);
  items[index] = buildTask({
    status, completedAt: status === 'completed' ? now.getTime() : null,
    ...(nextDate ? { repeatAdvanced: true } : {})
  }, task);
  wx.setStorageSync(key, items);
  return true;
}

type ScheduledTaskInput = Pick<Task, 'clientRequestId' | 'title' | 'taskDate' |
  'dueAt' | 'timePeriod' | 'remindAt' | 'reminderStatus'>;

function updateWechatReminderFields(id: string, update: (task: Task) => boolean): void {
  const key = TASK_KEY + activeSlot();
  const items = readRecords<Task>(key);
  const task = items.find(item => item.id === id && !item.deletedAt);
  if (!task) throw new Error('这项计划已不可用。');
  if (update(task)) wx.setStorageSync(key, items);
}

export const repository = {
  backupRecords() {
    return { entries: readEntries(true), tasks: readRecords<Task>(TASK_KEY + activeSlot()) };
  },
  mergeBackup(entries: Entry[], tasks: Task[]) {
    const current = this.backupRecords();
    const existingEntries = new Set(current.entries.map(entry => entry.id));
    const existingTasks = new Set(current.tasks.map(task => task.id));
    const addedEntries = purgeExpired(entries).filter(entry => !existingEntries.has(entry.id));
    const addedTasks = purgeExpired(tasks).filter(task => !existingTasks.has(task.id));
    if (!addedEntries.length && !addedTasks.length) return { entries: 0, tasks: 0 };

    // Publish both collections together only after their writes have succeeded.
    const currentSlot = activeSlot();
    const nextSlot = currentSlot === '' ? '.restore' : '';
    let committed = false;
    try {
      wx.setStorageSync(ENTRY_KEY + nextSlot, [...current.entries, ...addedEntries]);
      wx.setStorageSync(TASK_KEY + nextSlot, [...current.tasks, ...addedTasks]);
      wx.setStorageSync(SLOT_KEY, nextSlot);
      committed = true;
    } finally {
      dropInactiveSlot(committed ? currentSlot : nextSlot);
    }
    return { entries: addedEntries.length, tasks: addedTasks.length };
  },
  listEntries(includeDeleted = false): Entry[] {
    return readEntries().filter(item => includeDeleted || !item.deletedAt).sort((a, b) => b.updatedAt - a.updatedAt);
  },
  saveEntry(input: Partial<Entry>): Entry {
    const items = readEntries(true);
    const index = items.findIndex(item => item.id === input.id);
    const entry = buildEntry(input, items[index]);
    if (index >= 0) items[index] = entry; else items.push(entry);
    write(ENTRY_KEY, items);
    return entry;
  },
  createEntryOnce(input: Partial<Entry> & Pick<Entry, 'id'>): Entry {
    const key = ENTRY_KEY + activeSlot();
    const items = readRecords<Entry>(key);
    const existing = items.find(entry => entry.id === input.id);
    if (existing) return existing;
    const entry = buildEntry(input);
    wx.setStorageSync(key, [...items, entry]);
    return entry;
  },
  supplementEveningDraft(
    id: string, version: number, changes: Pick<Entry, 'content' | 'eveningCompletedPlans' | 'eveningTomorrowPlanIds'>
  ): boolean {
    const key = ENTRY_KEY + activeSlot();
    const items = readRecords<Entry>(key);
    const index = items.findIndex(entry => entry.id === id && entry.version === version && entry.isDraft && !entry.deletedAt);
    if (index < 0) return false;
    items[index] = buildEntry(changes, items[index]);
    wx.setStorageSync(key, items);
    return true;
  },
  setDiaryShareState(id: string, state: Entry['textShareState']): boolean {
    const key = ENTRY_KEY + activeSlot();
    const items = readRecords<Entry>(key);
    const index = items.findIndex(entry => entry.id === id && !entry.isDraft && !entry.deletedAt);
    if (index < 0) return false;
    if (items[index].textShareState === state) return true;
    items[index] = buildEntry({ textShareState: state }, items[index]);
    wx.setStorageSync(key, items);
    return true;
  },
  removeEntry(id: string): void {
    const items = readEntries(true);
    const index = items.findIndex(entry => entry.id === id);
    if (index < 0) return;
    items[index] = buildEntry({ deletedAt: Date.now(), visibility: 'private', sharedWith: [], textShareState: undefined }, items[index]);
    write(ENTRY_KEY, items);
  },
  restoreEntry(id: string): void {
    const items = readEntries(true);
    const index = items.findIndex(entry => entry.id === id);
    if (index < 0) return;
    items[index] = buildEntry({ deletedAt: null, visibility: 'private', sharedWith: [], textShareState: undefined }, items[index]);
    write(ENTRY_KEY, items);
  },
  purgeEntry(id: string): void {
    const items = readEntries(true);
    const removedPaths = items
      .filter(entry => entry.id === id)
      .flatMap(entry => entry.attachments?.map(item => item.filePath) ?? []);
    const remaining = items.filter(entry => entry.id !== id);
    write(ENTRY_KEY, remaining);
    discardUnusedPhotos(removedPaths, remaining);
  },
  discardUnusedEntryPhotos(paths: string[]): void {
    if (!paths.length) return;
    discardUnusedPhotos(paths, readEntries());
  },
  listTasks(includeDeleted = false): Task[] {
    return read<Task>(TASK_KEY).filter(item => includeDeleted || !item.deletedAt).sort((a, b) => (a.taskDate || '9999').localeCompare(b.taskDate || '9999'));
  },
  saveTask(input: Partial<Task>): Task {
    const key = TASK_KEY + activeSlot();
    const items = readRecords<Task>(key);
    const index = items.findIndex(item => item.id === input.id);
    const task = buildTask(input, items[index]);
    if (index >= 0) items[index] = task; else items.push(task);
    wx.setStorageSync(key, items);
    return task;
  },
  setWechatReminder(id: string, reminder: WechatPlanReminder): void {
    updateWechatReminderFields(id, task => {
      const previous = task.wechatReminder;
      const clearConsentIssue = task.wechatReminderConsentIssue && reminder.dueAt === task.dueAt &&
        (reminder.status === 'registering' || reminder.status === 'queued');
      if (!clearConsentIssue && previous?.token === reminder.token && previous.status === reminder.status &&
          previous.dueAt === reminder.dueAt && previous.failureReason === reminder.failureReason &&
          previous.pendingEdit?.token === reminder.pendingEdit?.token && previous.pendingEdit?.note === reminder.pendingEdit?.note) return false;
      task.wechatReminder = reminder;
      if (clearConsentIssue) delete task.wechatReminderConsentIssue;
      return true;
    });
  },
  setWechatReminderConsentIssue(id: string, issue: WechatReminderConsentIssue): void {
    updateWechatReminderFields(id, task => {
      if (task.wechatReminderConsentIssue === issue) return false;
      task.wechatReminderConsentIssue = issue;
      return true;
    });
  },
  advanceOverdueRepeats(): void {
    const key = TASK_KEY + activeSlot();
    const items = readRecords<Task>(key);
    const today = localDate();
    const activeBySeries = new Map<string, number>();
    let changed = false;
    items.forEach((task, index) => {
      if (task.repeatAdvanced) return;
      const seriesId = taskSeriesKey(task);
      const previousIndex = activeBySeries.get(seriesId);
      const latest = previousIndex === undefined || task.createdAt >= items[previousIndex].createdAt;
      if (previousIndex !== undefined) {
        // A merged backup can contain an older copy that was active on another device.
        const prior = latest ? previousIndex : index;
        items[prior] = buildTask({ repeatAdvanced: true }, items[prior]);
        changed = true;
      }
      if (latest) {
        activeBySeries.set(seriesId, index);
      }
    });
    for (const index of activeBySeries.values()) {
      const task = items[index];
      if (task.deletedAt || task.status !== 'pending' || !task.taskDate || task.taskDate >= today ||
          (task.repeatRule !== 'daily' && task.repeatRule !== 'weekly' && task.repeatRule !== 'monthly')) continue;
      const nextDate = nextRepeatDate(task.taskDate, task.repeatRule, today);
      if (nextDate && appendRepeatOccurrence(items, task, nextDate)) {
        items[index] = buildTask({ repeatAdvanced: true }, task);
        changed = true;
      }
    }
    if (changed) wx.setStorageSync(key, items);
  },
  setTaskCompleted(id: string, completed: boolean): void {
    updateTaskStatus(id, completed ? 'completed' : 'pending');
  },
  skipTaskOccurrence(id: string): boolean {
    return updateTaskStatus(id, 'skipped');
  },
  skipSinglePlan(id: string): boolean {
    return updateTaskStatus(id, 'skipped', isOverdueSinglePlan);
  },
  restoreSkippedSinglePlan(id: string, taskDate: string, time: string): Task | undefined {
    const key = TASK_KEY + activeSlot();
    const items = readRecords<Task>(key);
    const index = items.findIndex(task => task.id === id && isSkippedSinglePlan(task));
    if (index < 0) return;

    const task = items[index];
    const now = new Date();
    if (taskDate !== localDate(now) && taskDate !== tomorrowDate(now)) throw new Error('日期已变，请重新选择。');
    const schedule = taskSchedule(taskDate, time, task.timePeriod);
    if ((task.dueAt || time) && !(schedule.dueAt && schedule.dueAt > now.getTime())) {
      throw new Error('请选择一个尚未到的时间。');
    }
    const restored = buildTask({ ...schedule, status: 'pending', completedAt: null }, task);
    items[index] = restored;
    wx.setStorageSync(key, items);
    return restored;
  },
  addTasksOnce(inputs: ScheduledTaskInput[]): { tasks: Task[]; addedCount: number } {
    const key = TASK_KEY + activeSlot();
    const items = readRecords<Task>(key);
    const existing = new Map(items.map(task => [task.clientRequestId, task]));
    const newTasks: Task[] = [];
    const tasks = inputs.map(input => {
      const previous = existing.get(input.clientRequestId);
      if (previous) return previous;
      const task = buildTask(input);
      newTasks.push(task);
      existing.set(task.clientRequestId, task);
      return task;
    });
    if (newTasks.length) wx.setStorageSync(key, [...items, ...newTasks]);
    return { tasks, addedCount: newTasks.length };
  },
  removeTask(id: string): void {
    const key = TASK_KEY + activeSlot();
    const items = readRecords<Task>(key);
    const index = items.findIndex(task => task.id === id);
    if (index < 0) return;
    items[index] = buildTask({ deletedAt: Date.now() }, items[index]);
    wx.setStorageSync(key, items);
  },
  restoreTask(id: string): void {
    const key = TASK_KEY + activeSlot();
    const items = readRecords<Task>(key);
    const index = items.findIndex(task => task.id === id);
    if (index < 0) return;
    items[index] = buildTask({ deletedAt: null }, items[index]);
    wx.setStorageSync(key, items);
  },
  purgeTask(id: string): void {
    const key = TASK_KEY + activeSlot();
    const items = readRecords<Task>(key);
    wx.setStorageSync(key, items.filter(task => task.id !== id));
  },
  getNickname(): string {
    try {
      const stored: unknown = wx.getStorageSync(PROFILE_NAME_KEY);
      return typeof stored === 'string' ? Array.from(stored.trim()).slice(0, 12).join('') : '';
    } catch {
      return '';
    }
  },
  setNickname(name: string): string {
    const normalized = Array.from(name.trim()).slice(0, 12).join('');
    if (normalized) wx.setStorageSync(PROFILE_NAME_KEY, normalized);
    else wx.removeStorageSync(PROFILE_NAME_KEY);
    return normalized;
  },
  getAvatar(): string {
    try {
      const stored: unknown = wx.getStorageSync(PROFILE_AVATAR_KEY);
      return typeof stored === 'string' ? stored.trim() : '';
    } catch {
      return '';
    }
  },
  setAvatar(path: string): string {
    const previous = this.getAvatar();
    const normalized = path.trim();
    if (normalized) wx.setStorageSync(PROFILE_AVATAR_KEY, normalized);
    else wx.removeStorageSync(PROFILE_AVATAR_KEY);
    if (previous && previous !== normalized && isManagedAvatar(previous)) discardPhoto(previous);
    return normalized;
  }
};
