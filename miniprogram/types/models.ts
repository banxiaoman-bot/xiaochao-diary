export type Visibility = 'private' | 'shared';
export type TaskStatus = 'pending' | 'completed' | 'skipped';
export type RepeatRule = 'none' | 'daily' | 'weekly' | 'monthly';
export type WechatReminderConsentIssue = 'declined' | 'disabled';
export interface WechatReminderEdit {
  token: string;
  title: string;
  note?: string;
  taskDate: string;
  time: string;
  dueAt: number;
}

export interface WechatPlanReminder {
  token: string;
  previousToken?: string;
  dueAt: number;
  status: 'registering' | 'queued' | 'sending' | 'sent' | 'cancelled' | 'failed' | 'unknown';
  failureReason?: 'authorization';
  pendingEdit?: WechatReminderEdit;
}

export interface Attachment {
  id: string;
  filePath: string;
  cloudFileId?: string;
  width?: number;
  height?: number;
  createdAt: number;
}

export interface Entry {
  id: string;
  userId: string;
  title: string;
  content: string;
  mood: string;
  tags: string[];
  entryDate: string;
  visibility: Visibility;
  sharedWith: string[];
  attachments: Attachment[];
  isDraft: boolean;
  textShareState?: 'pending' | 'active';
  eveningCompletedPlans?: Pick<Task, 'id' | 'title'>[];
  eveningTomorrowPlanIds?: string[];
  createdAt: number;
  updatedAt: number;
  deletedAt: number | null;
  syncStatus: 'local' | 'synced' | 'pending';
  version: number;
  clientRequestId: string;
}

export interface Task {
  id: string;
  userId: string;
  title: string;
  note: string;
  taskDate: string | null;
  timePeriod?: string;
  dueAt: number | null;
  remindAt: number | null;
  reminderStatus: 'unset' | 'pending-authorization' | 'authorized' | 'failed';
  wechatReminder?: WechatPlanReminder;
  wechatReminderConsentIssue?: WechatReminderConsentIssue;
  priority: 'normal' | 'high';
  status: TaskStatus;
  repeatRule: RepeatRule;
  repeatEndAt: number | null;
  repeatSeriesId?: string;
  repeatAdvanced?: boolean;
  completedAt: number | null;
  createdAt: number;
  updatedAt: number;
  deletedAt: number | null;
  syncStatus: 'local' | 'synced' | 'pending';
  version: number;
  clientRequestId: string;
}

export interface EntryTemplate {
  id: string;
  name: string;
  description: string;
  icon: string;
  prompts: string[];
}
