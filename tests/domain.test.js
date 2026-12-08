const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');

function loadTypeScriptModule(relativePath) {
  const source = fs.readFileSync(path.join(__dirname, relativePath), 'utf8');
  const output = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } }).outputText;
  const loaded = { exports: {} };
  const localRequire = request => {
    if (request.endsWith('/data/templates')) return loadTypeScriptModule('../miniprogram/data/templates.ts');
    throw new Error(`Unexpected test dependency: ${request}`);
  };
  new Function('exports', 'module', 'require', output)(loaded.exports, loaded, localRequire);
  return loaded.exports;
}

const domain = loadTypeScriptModule('../miniprogram/utils/domain.ts');
const { ENTRY_TEMPLATES } = loadTypeScriptModule('../miniprogram/data/templates.ts');
const { nextRepeatDate, isOverdue, canReadEntry, purgeExpired, applyTemplate } = domain;

test('指定好友可以读取，其他用户不能读取', () => {
  const entry = { userId: 'owner', visibility: 'shared', sharedWith: ['friend'], deletedAt: null };
  assert.equal(canReadEntry(entry, 'owner'), true);
  assert.equal(canReadEntry(entry, 'friend'), true);
  assert.equal(canReadEntry(entry, 'stranger'), false);
});

test('取消分享后，原好友失去访问权限', () => {
  const entry = { userId: 'owner', visibility: 'private', sharedWith: [], deletedAt: null };
  assert.equal(canReadEntry(entry, 'friend'), false);
});

test('重复计划支持每周和月末', () => {
  assert.equal(nextRepeatDate('2026-12-05', 'weekly'), '2026-12-12');
  assert.equal(nextRepeatDate('2026-12-31', 'monthly'), '2027-01-31');
  assert.equal(nextRepeatDate('2026-01-31', 'monthly'), '2026-02-28');
  assert.equal(nextRepeatDate('2028-01-31', 'monthly'), '2028-02-29');
  assert.equal(nextRepeatDate('2026-01-31', 'monthly', '2026-04-10'), '2026-04-30');
  assert.equal(nextRepeatDate('2026-01-05', 'monthly', '2026-04-10'), '2026-05-05');
  assert.equal(nextRepeatDate('2026-12-05', 'none'), null);
});

test('只有待完成且超过日期或时间的计划为逾期', () => {
  const now = new Date(2026, 11, 5, 12);
  assert.equal(isOverdue({ taskDate: '2026-12-04', dueAt: null, status: 'pending' }, now), true);
  assert.equal(isOverdue({ taskDate: '2026-12-04', dueAt: null, status: 'completed' }, now), false);
  assert.equal(isOverdue({ taskDate: '2026-12-04', dueAt: null, status: 'skipped' }, now), false);
  assert.equal(isOverdue({ taskDate: null, dueAt: null, status: 'pending' }, now), false);
});

test('切换快捷模板不累加提示语，保留真实日记内容', () => {
  const daily = ENTRY_TEMPLATES.find(template => template.id === 'daily');
  const work = ENTRY_TEMPLATES.find(template => template.id === 'work');
  const first = applyTemplate('', daily);
  const switched = applyTemplate(first, work);
  assert.equal(switched.includes('有什么值得记住的小事？'), false);
  assert.equal(switched.includes('今天完成了什么？'), true);
  const withRealContent = applyTemplate('完成了方案初稿。', work);
  assert.equal(withRealContent.includes('完成了方案初稿。'), true);
  assert.equal(withRealContent.includes('今天完成了什么？'), true);
});

test('回收站内容保留30天后清理', () => {
  const now = Date.now();
  const items = [{ deletedAt: now - 29 * 86400000 }, { deletedAt: now - 31 * 86400000 }, { deletedAt: null }];
  assert.deepEqual(purgeExpired(items, now), [items[0], items[2]]);
});
