const { createHash } = require('crypto');
const cloud = require('wx-server-sdk');

cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });
const db = cloud.database();
const reminders = db.collection('reminderAuthorizations');
const env = typeof process !== 'undefined' && process.env ? process.env : {};
const templateId = env.REMINDER_TEMPLATE_ID?.trim() || '';
const appId = env.ALLOWED_APPID?.trim() || '';
const BATCH_SIZE = 20;
const MAX_SCANNED = 100;
const CONCURRENCY = 5;
const MAX_CONFLICT_RETRIES = 3;
const MAX_RETRY_AGE_MS = 15 * 60 * 1000;
const TIME_BUDGET_MS = 15000;
const miniprogramStates = new Set(['developer', 'trial', 'formal']);
const knownFailures = new Set([40003, 40037, 41030, 43101, 43107, 45168, 47003, -604101]);

function reminderId(owner, taskId) {
  return createHash('sha256').update(`scheduled-plan:${owner}:${taskId}`).digest('hex').slice(0, 32);
}

function validId(value) {
  return typeof value === 'string' && /^[a-zA-Z0-9_-]{1,160}$/.test(value);
}

function messageTitle(title) {
  return typeof title === 'string' ? Array.from(title.trim().replace(/\s+/gu, ' ')).slice(0, 20).join('') : '';
}

function validReminderTime(dueAt) {
  return Number.isSafeInteger(dueAt) && dueAt > Date.now() && dueAt < Date.UTC(2100, 0, 1);
}

function describe(record) {
  const status = record.status === 'sending' && Date.now() - record.updatedAt > 120000 ? 'unknown' : record.status;
  const failure = status === 'failed' && record.failureReason === 'authorization' ? { failureReason: 'authorization' } : {};
  return { token: record.token, dueAt: record.dueAt, status, ...failure };
}

async function find(id) {
  return (await reminders.where({ _id: id }).limit(1).get()).data[0];
}

async function change(record, data) {
  const { stats } = await reminders.where({ _id: record._id, token: record.token, status: record.status }).update({ data });
  return stats.updated === 1;
}

async function add(id, data) {
  try {
    await reminders.add({ data: { ...data, _id: id } });
    return data;
  } catch (error) {
    const existing = await find(id);
    if (existing) return existing;
    throw error;
  }
}

async function schedule(event, owner, id, current) {
  const { token, previousToken, dueAt } = event;
  const title = messageTitle(event.title);
  if (current?.token === token || current?.status === 'queued' || current?.status === 'sending' ||
      current?.status === 'unknown' || (current?.status === 'sent' && current.dueAt === dueAt)) return current;
  if (!title || !validReminderTime(dueAt)) return null;
  const miniprogramState = miniprogramStates.has(event.miniprogramState) ? event.miniprogramState : 'formal';
  const job = { token, dueAt, title, recipient: owner, taskId: event.taskId, miniprogramState, status: 'queued', updatedAt: Date.now() };
  if (!current) return add(id, job);
  if (current.token !== previousToken) return current;
  return await change(current, { ...job, failureReason: db.command.remove(), retryCount: db.command.remove() }) ? job : find(id);
}

async function reschedule(event, owner, id, current) {
  const { token, previousToken, dueAt } = event;
  if (current?.token === token) return { ok: true, reminder: describe(current) };
  if (!validReminderTime(dueAt)) return { ok: true, expired: true };
  const title = messageTitle(event.title);
  if (!title || !validId(previousToken)) return { ok: false, message: '计划提醒信息无效。' };

  if (current?.status === 'queued' && current.token === previousToken) {
    // Move the existing grant to a new token so a timer holding the old time cannot claim it.
    const updated = { token, dueAt, title, updatedAt: Date.now() };
    current = await change(current, updated) ? { ...current, ...updated } : await find(id);
  } else if (event.registering === true && (!current || (current.token === event.registrationPreviousToken &&
      current.status !== 'queued' && current.status !== 'sending'))) {
    current = await schedule({ ...event, previousToken: event.registrationPreviousToken }, owner, id, current);
  }
  return { ok: true, reminder: current ? describe(current) : null };
}

function withoutMessage() {
  return {
    title: db.command.remove(), recipient: db.command.remove(),
    taskId: db.command.remove(), miniprogramState: db.command.remove()
  };
}

async function cancel(event, id, current) {
  const tombstone = { token: event.token, dueAt: event.dueAt, status: 'cancelled', updatedAt: Date.now() };
  if (!current) current = await add(id, tombstone);
  if (current.status === 'queued') {
    const cancelled = current.token === event.previousToken ? tombstone : { status: 'cancelled', updatedAt: Date.now() };
    return await change(current, { ...cancelled, ...withoutMessage() }) ? { ...current, ...cancelled } : find(id);
  }
  // Also invalidate a delayed registration that has not yet replaced the terminal record.
  if (current.token !== event.token && current.token === event.previousToken && current.status !== 'sending' && current.status !== 'unknown') {
    return await change(current, { ...tombstone, ...withoutMessage() }) ? tombstone : find(id);
  }
  return current;
}

function displayTime(timestamp) {
  const local = new Date(timestamp + 8 * 60 * 60 * 1000);
  const pad = value => String(value).padStart(2, '0');
  return `${local.getUTCFullYear()}年${local.getUTCMonth() + 1}月${local.getUTCDate()}日 ${pad(local.getUTCHours())}:${pad(local.getUTCMinutes())}`;
}

async function deliverJob(job, now) {
  const sending = { ...job, status: 'sending' };
  if (!await change(job, { status: 'sending', updatedAt: Date.now(), ...withoutMessage() })) return 'skipped';
  let status = 'sent';
  let failureReason;
  try {
    const destination = validId(job.taskId) ? {
      page: `pages/plans/index?reminderTask=${encodeURIComponent(job.taskId)}`,
      miniprogramState: job.miniprogramState
    } : {};
    const response = await cloud.openapi.subscribeMessage.send({
      touser: job.recipient,
      templateId,
      ...destination,
      data: { thing1: { value: job.title }, time2: { value: displayTime(job.dueAt) } }
    });
    const code = response?.errCode ?? response?.errcode;
    if (code !== 0 && !(code === undefined && response?.errMsg === 'openapi.subscribeMessage.send:ok')) throw response;
  } catch (error) {
    const code = Number(error?.errCode ?? error?.errcode);
    console.warn('Plan reminder delivery', { code, requestId: error?.requestId });
    if (code === 43108) {
      const retryCount = (Number(job.retryCount) || 0) + 1;
      if (retryCount <= MAX_CONFLICT_RETRIES && now - job.dueAt < MAX_RETRY_AGE_MS) {
        await change(sending, {
          status: 'queued', updatedAt: Date.now(), retryCount, title: job.title, recipient: job.recipient,
          ...(job.taskId ? { taskId: job.taskId, miniprogramState: job.miniprogramState } : {})
        });
        return 'requeued';
      }
      status = 'failed';
    } else {
      status = knownFailures.has(code) ? 'failed' : 'unknown';
      if (code === 43101) failureReason = 'authorization';
    }
  }
  await change(sending, { status, updatedAt: Date.now(), retryCount: db.command.remove(), ...(failureReason ? { failureReason } : {}) });
  return status === 'sent' ? 'sent' : 'failed';
}

async function deliverDue() {
  const startedAt = Date.now();
  const seenIds = new Set();
  let scanned = 0;
  let sent = 0;
  while (scanned < MAX_SCANNED && Date.now() - startedAt < TIME_BUDGET_MS) {
    const now = Date.now();
    const { data } = await reminders.where({ status: 'queued', dueAt: db.command.lte(now) }).orderBy('dueAt', 'asc').limit(BATCH_SIZE).get();
    if (!data.length) break;
    const fresh = data.filter(job => !seenIds.has(job._id));
    if (!fresh.length) break;
    fresh.forEach(job => seenIds.add(job._id));
    const batch = fresh.slice(0, MAX_SCANNED - scanned);
    scanned += batch.length;
    let progressed = 0;
    for (let i = 0; i < batch.length; i += CONCURRENCY) {
      const outcomes = await Promise.all(batch.slice(i, i + CONCURRENCY).map(job => deliverJob(job, now)));
      for (const outcome of outcomes) {
        if (outcome === 'sent') { sent++; progressed++; }
        else if (outcome === 'failed') progressed++;
      }
    }
    if (data.length < BATCH_SIZE || progressed === 0) break;
  }
  return { scanned, sent };
}

exports.main = async (event = {}) => {
  if (!appId || !templateId) return { ok: false, message: '微信提醒服务尚未配置。' };
  const context = cloud.getWXContext();
  if (context.SOURCE === 'wx_trigger') return deliverDue();
  if (!context.OPENID || context.APPID !== appId) return { ok: false, message: '请在小抄日记内设置计划提醒。' };
  if (event.action === 'statuses' && Array.isArray(event.taskIds) && event.taskIds.length > 0 &&
      event.taskIds.length <= 50 && event.taskIds.every(validId)) {
    const ids = new Map(event.taskIds.map(id => [reminderId(context.OPENID, id), id]));
    const { data } = await reminders.where({ _id: db.command.in([...ids.keys()]) }).limit(ids.size).get();
    return { ok: true, reminders: data.map(record => ({ ...describe(record), taskId: ids.get(record._id) })) };
  }
  if (!validId(event.taskId) || !validId(event.token) || !Number.isSafeInteger(event.dueAt) ||
      (event.previousToken != null && !validId(event.previousToken))) return { ok: false, message: '计划提醒信息无效。' };
  const id = reminderId(context.OPENID, event.taskId);
  const current = await find(id);
  if (event.action === 'schedule') {
    const record = await schedule(event, context.OPENID, id, current);
    return record ? { ok: true, reminder: describe(record) } : { ok: false, message: '计划时间已过，请改期后重新设置。' };
  }
  if (event.action === 'reschedule') return reschedule(event, context.OPENID, id, current);
  if (event.action === 'cancel') {
    const record = await cancel(event, id, current);
    return { ok: true, reminder: describe(record) };
  }
  return { ok: false, message: '计划提醒操作无效。' };
};
