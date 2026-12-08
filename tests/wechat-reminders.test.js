const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../cloudfunctions/reminderService/index.js'), 'utf8');
const appId = 'test-app';
const date = Date.UTC(2026, 11, 6, 8, 10);
const plan = { taskId: 'record-test', token: 'wechat-first', title: '准备明天的材料', dueAt: date, miniprogramState: 'developer' };

function fixture(send = async () => ({ errCode: 0 }), beforeUpdate = () => {}) {
  const records = new Map();
  const messages = [];
  const remove = Symbol('remove field');
  let now = date - 60000;
  let context;
  const command = { remove: () => remove, lte: value => actual => actual <= value, in: list => actual => list.includes(actual) };
  const collection = {
    where(query) {
      const matching = () => [...records.values()].filter(record => Object.entries(query).every(([key, value]) =>
        typeof value === 'function' ? value(record[key]) : record[key] === value));
      return {
        orderBy() { return this; },
        limit(count) { return { get: async () => ({ data: matching().slice(0, count).map(record => ({ ...record })) }) }; },
        async update({ data }) {
          await beforeUpdate(data);
          const rows = matching();
          for (const row of rows) {
            for (const [key, value] of Object.entries(data)) {
              if (value === remove) delete row[key];
              else row[key] = value;
            }
          }
          return { stats: { updated: rows.length } };
        }
      };
    },
    async add({ data }) {
      if (records.has(data._id)) throw new Error('duplicate id');
      records.set(data._id, { ...data });
    }
  };
  const cloud = {
    init() {}, getWXContext: () => context,
    database: () => ({ command, collection: () => collection }),
    openapi: { subscribeMessage: { send: async message => { messages.push(message); return send(message); } } }
  };
  const sandbox = {
    exports: {}, process: { env: { ALLOWED_APPID: appId, REMINDER_TEMPLATE_ID: 'test-template' } }, console: { warn() {} },
    Date: class extends Date { static now() { return now; } },
    require: name => name === 'wx-server-sdk' ? cloud : require(name)
  };
  vm.runInNewContext(source, sandbox);
  return {
    records, messages,
    app(event, user = 'owner') {
      context = { OPENID: user, APPID: appId, SOURCE: 'wx_client' };
      return sandbox.exports.main(event);
    },
    tick(at) {
      now = at;
      context = { SOURCE: 'wx_trigger' };
      return sandbox.exports.main();
    }
  };
}

test('授权登记后等到计划时间，两个重叠触发器合计只发一条', async () => {
  const { app, tick, messages, records } = fixture();
  const results = await Promise.all([app({ ...plan, action: 'schedule', page: 'ignored' }), app({ ...plan, action: 'schedule' })]);
  assert.ok(results.every(result => result.reminder.status === 'queued'));
  assert.equal((await tick(date - 1)).sent, 0);
  await app({ Type: 'Timer', SOURCE: 'wx_trigger' });
  assert.equal(messages.length, 0);
  await Promise.all([tick(date), tick(date)]);
  assert.equal((await tick(date + 60000)).sent, 0);
  assert.equal(messages.length, 1);
  assert.equal(messages[0].touser, 'owner');
  assert.equal(messages[0].page, 'pages/plans/index?reminderTask=record-test');
  assert.equal(messages[0].miniprogramState, 'developer');
  assert.equal(messages[0].data.thing1.value, plan.title);
  assert.equal(messages[0].data.time2.value, '2026年12月6日 16:10');
  assert.equal((await app({ action: 'statuses', taskIds: [plan.taskId] }, 'other')).reminders.length, 0);
  const [record] = records.values();
  assert.equal(record.status, 'sent');
  assert.equal(record.title, undefined);
  assert.equal(record.recipient, undefined);
});

test('仍可发送已排队的旧提醒，并在系统拒绝并发时保留新版跳转参数', async () => {
  let attempts = 0;
  const { app, tick, messages, records } = fixture(async () => {
    if (++attempts === 1) throw { errCode: 43108 };
    return { errCode: 0 };
  });
  await app({ ...plan, action: 'schedule', miniprogramState: 'trial' });
  await tick(date);
  await tick(date + 60000);
  assert.equal(messages[1].page, 'pages/plans/index?reminderTask=record-test');
  assert.equal(messages[1].miniprogramState, 'trial');

  records.set('prior-job', { _id: 'prior-job', token: 'prior', status: 'queued', dueAt: date, title: '旧计划', recipient: 'owner' });
  assert.equal((await tick(date + 120000)).sent, 1);
  assert.equal(messages[2].page, undefined);
});

test('取消会挡住迟到的登记，重新授权只在新时间发一次', async () => {
  const { app, tick, messages } = fixture();
  await app({ ...plan, action: 'schedule' });
  await app({ ...plan, action: 'cancel' });
  assert.equal((await app({ ...plan, action: 'schedule' })).reminder.status, 'cancelled');
  const next = { ...plan, token: 'wechat-second', previousToken: plan.token, dueAt: date + 60000 };
  assert.equal((await app({ ...next, action: 'schedule' })).reminder.status, 'queued');
  assert.equal((await tick(date)).sent, 0);
  assert.equal((await tick(next.dueAt)).sent, 1);
  assert.equal(messages.length, 1);
});

test('取消先于首次登记到达时，云端记住取消', async () => {
  const { app, tick, messages } = fixture();
  assert.equal((await app({ ...plan, action: 'cancel' })).reminder.status, 'cancelled');
  assert.equal((await app({ ...plan, action: 'schedule' })).reminder.status, 'cancelled');
  await tick(date);
  assert.equal(messages.length, 0);
});

test('改期抢在旧触发器锁定之前，用原授权仅在新时间发送', async () => {
  let releaseOldClaim;
  let readOldJob;
  const oldClaim = new Promise(resolve => { releaseOldClaim = resolve; });
  const timerRead = new Promise(resolve => { readOldJob = resolve; });
  let pauseClaim = true;
  const { app, tick, messages } = fixture(undefined, data => {
    if (pauseClaim && data.status === 'sending') {
      pauseClaim = false;
      readOldJob();
      return oldClaim;
    }
  });
  await app({ ...plan, action: 'schedule' });
  const oldTimer = tick(date);
  await timerRead;
  const moved = { ...plan, action: 'reschedule', previousToken: plan.token, token: 'wechat-moved', dueAt: date + 180000 };
  try {
    assert.equal((await app(moved)).reminder.dueAt, moved.dueAt);
    assert.equal((await app(moved)).reminder.token, moved.token);
  } finally {
    releaseOldClaim();
  }
  assert.equal((await oldTimer).sent, 0);
  assert.equal((await tick(moved.dueAt - 1)).sent, 0);
  await Promise.all([tick(moved.dueAt), tick(moved.dueAt)]);
  assert.equal(messages.length, 1);
  assert.equal(messages[0].data.time2.value, '2026年12月6日 16:13');
  assert.equal(messages[0].page, 'pages/plans/index?reminderTask=record-test');
});

test('提醒已进入发送时等待结果，已发送后仅在重新登记时排新提醒', async () => {
  let allowSend;
  let startedSend;
  const firstSend = new Promise(resolve => { allowSend = resolve; });
  const sending = new Promise(resolve => { startedSend = resolve; });
  const { app, tick, messages } = fixture(async () => {
    startedSend();
    await firstSend;
    return { errCode: 0 };
  });
  await app({ ...plan, action: 'schedule' });
  const timer = tick(date);
  await sending;
  const moved = { ...plan, action: 'reschedule', previousToken: plan.token, token: 'wechat-moved', dueAt: date + 180000 };
  try {
    assert.equal((await app(moved)).reminder.status, 'sending');
  } finally {
    allowSend();
  }
  assert.equal((await timer).sent, 1);
  assert.equal((await app(moved)).reminder.status, 'sent');
  assert.equal((await tick(date + 60000)).scanned, 0);
  await app({ ...moved, action: 'schedule', token: 'wechat-new-grant' });
  assert.equal((await tick(moved.dueAt)).sent, 1);
  assert.equal(messages.length, 2);
});

test('已授权但首次登记未到达时，可以直接登记到新时间', async () => {
  const { app, tick, messages } = fixture();
  const moved = { ...plan, action: 'reschedule', previousToken: plan.token, token: 'wechat-moved', dueAt: date + 180000, registering: true };
  assert.equal((await app(moved)).reminder.token, moved.token);
  assert.equal((await app({ ...plan, action: 'schedule' })).reminder.dueAt, moved.dueAt);
  await tick(date);
  assert.equal(messages.length, 0);
  await tick(moved.dueAt);
  assert.equal(messages.length, 1);
});

test('微信返回未订阅会记录授权失效，成功重设后清除失败原因', async () => {
  let refused = true;
  const { app, tick, messages } = fixture(async () => {
    if (refused) { refused = false; throw { errCode: 43101 }; }
    return { errCode: 0 };
  });
  await app({ ...plan, action: 'schedule' });
  await tick(date);
  const failed = (await app({ action: 'statuses', taskIds: [plan.taskId] })).reminders[0];
  assert.equal(failed.status, 'failed');
  assert.equal(failed.failureReason, 'authorization');
  const next = { ...plan, token: 'new-grant', previousToken: plan.token, dueAt: date + 60000 };
  const queued = (await app({ ...next, action: 'schedule' })).reminder;
  assert.equal(queued.status, 'queued');
  assert.equal(queued.failureReason, undefined);
  await tick(next.dueAt);
  const sent = (await app({ action: 'statuses', taskIds: [plan.taskId] })).reminders[0];
  assert.equal(sent.status, 'sent');
  assert.equal(sent.failureReason, undefined);
  assert.equal(messages.length, 2);
});

test('发送结果待确认时，取消迟到请求或改到新时间都不会重复发送', async () => {
  for (const [error, expected] of [[{ errCode: 47003 }, 'failed'], [new Error('timeout'), 'unknown']]) {
    const { app, tick, messages } = fixture(async () => { throw error; });
    await app({ ...plan, action: 'schedule' });
    await tick(date);
    await tick(date + 60000);
    const result = await app({ action: 'statuses', taskIds: [plan.taskId] });
    assert.equal(result.reminders[0].status, expected);
    assert.equal(result.reminders[0].failureReason, undefined);
    if (expected === 'unknown') {
      const next = { ...plan, token: 'new-grant', previousToken: plan.token, dueAt: date + 120000 };
      assert.equal((await app({ ...next, action: 'cancel' })).reminder.status, 'unknown');
      assert.equal((await app({ ...next, action: 'schedule' })).reminder.status, 'unknown');
      await tick(next.dueAt);
    }
    assert.equal(messages.length, 1);
  }
});

test('单次定时扫描可处理超过20条到期提醒，并对43108重试次数设上限避免阻塞队列', async () => {
  const { app, tick, messages, records } = fixture(async message => {
    if (message.touser === 'busy-user') throw { errCode: 43108 };
    return { errCode: 0 };
  });
  await app({ ...plan, action: 'schedule', taskId: 'busy-task', token: 'busy-token', title: '频繁冲突任务' }, 'busy-user');
  for (let i = 0; i < 25; i++) {
    await app({ ...plan, action: 'schedule', taskId: `batch-${i}`, token: `token-${i}`, title: `批量计划 ${i}` }, `user-${i}`);
  }
  const firstTick = await tick(date);
  assert.equal(firstTick.scanned, 26);
  assert.equal(firstTick.sent, 25);

  for (let attempt = 1; attempt <= 3; attempt++) {
    await tick(date + attempt * 60000);
  }
  const busyStatus = (await app({ action: 'statuses', taskIds: ['busy-task'] }, 'busy-user')).reminders[0];
  assert.equal(busyStatus.status, 'failed');
  assert.equal(records.get([...records.keys()].find(id => records.get(id).status === 'failed')).retryCount, undefined);
});
