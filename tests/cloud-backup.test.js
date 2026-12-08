const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');

function createFixture() {
  const documents = new Map();
  const cloudFiles = new Map();
  let owner = 'test-owner';
  let device;
  let rejectUpload = false;
  let rejectStorageKey = '';
  let networkType = 'wifi';
  let beforeUpload;
  const actions = [];

  function query(filter) {
    const matches = () => [...documents.values()].filter(document => Object.entries(filter).every(
      ([name, value]) => value?.lt !== undefined ? document[name] < value.lt : document[name] === value
    ));
    return {
      limit() { return this; },
      async get() { return { data: structuredClone(matches().slice(0, 1)) }; },
      async count() { return { total: matches().length }; },
      async update({ data }) {
        const found = matches();
        for (const document of found) documents.set(document._id, { ...document, ...structuredClone(data) });
        return { stats: { updated: found.length } };
      }
    };
  }

  const server = {
    init() {},
    getWXContext: () => ({ OPENID: owner, ENV: 'test-env' }),
    database: () => ({
      command: { lt: value => ({ lt: value }) },
      collection: () => ({
        where: query,
        async add({ data }) {
          assert.ok(!documents.has(data._id), 'duplicate cloud document');
          documents.set(data._id, structuredClone(data));
        },
        doc: id => ({ async remove() { documents.delete(id); } })
      })
    }),
    async deleteFile({ fileList }) {
      return { fileList: fileList.map(id => ({ status: cloudFiles.delete(id) ? 0 : -503003 })) };
    }
  };
  const backend = { exports: {} };
  const source = fs.readFileSync(path.resolve(__dirname, '../cloudfunctions/diaryBackup/index.js'), 'utf8');
  new Function('require', 'module', 'exports', source)(
    id => id === 'wx-server-sdk' ? server : require(id), backend, backend.exports
  );

  const wx = {
    env: { USER_DATA_PATH: '/user-data' },
    async getNetworkType() { return { networkType }; },
    getStorageSync: key => structuredClone(device.storage.get(key) ?? ''),
    setStorageSync(key, value) {
      if (key === rejectStorageKey) throw new Error('mock storage quota');
      device.storage.set(key, structuredClone(value));
    },
    removeStorageSync: key => device.storage.delete(key),
    getFileSystemManager: () => ({
      accessSync(file) {
        if (!device.files.has(file) && !device.dirs.has(file)) throw new Error('missing file');
      },
      mkdirSync: directory => device.dirs.add(directory),
      copyFileSync(source, target) {
        assert.ok(device.files.has(source), 'cannot copy missing file');
        device.files.set(target, device.files.get(source));
      },
      unlinkSync: file => device.files.delete(file)
    }),
    cloud: {
      init({ env }) { assert.equal(env, 'test-env'); },
      async callFunction({ name, data }) {
        assert.equal(name, 'diaryBackup');
        actions.push(data.action);
        return { result: await backend.exports.main(data) };
      },
      async uploadFile({ cloudPath, filePath }) {
        await beforeUpload?.();
        if (rejectUpload) throw new Error('mock upload failed');
        const fileID = 'cloud://test-env.test-bucket/' + cloudPath;
        cloudFiles.set(fileID, { owner, bytes: device.files.get(filePath) });
        return { fileID };
      },
      async downloadFile({ fileID }) {
        const cloudFile = cloudFiles.get(fileID);
        assert.equal(cloudFile?.owner, owner);
        const tempFilePath = '/tmp/' + fileID.split('/').at(-1);
        device.files.set(tempFilePath, cloudFile.bytes);
        return { tempFilePath };
      }
    }
  };

  const modules = new Map();
  function load(file) {
    if (file.endsWith(path.join('config', 'cloud.ts'))) return { CLOUD_ENV_ID: 'test-env' };
    if (modules.has(file)) return modules.get(file).exports;
    const module = { exports: {} };
    modules.set(file, module);
    const compiled = ts.transpileModule(fs.readFileSync(file, 'utf8'), {
      compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS }
    }).outputText;
    new Function('require', 'module', 'exports', 'wx', compiled)(
      id => load(path.resolve(path.dirname(file), id + '.ts')), module, module.exports, wx
    );
    return module.exports;
  }

  const root = path.resolve(__dirname, '../miniprogram/services');
  return {
    repo: load(path.join(root, 'repository.ts')).repository,
    client: load(path.join(root, 'cloud-backup.ts')),
    automation: load(path.join(root, 'automatic-backup.ts')),
    call: event => backend.exports.main(event),
    useDevice() {
      device = { storage: new Map(), dirs: new Set(), files: new Map() };
      return device;
    },
    useOwner(value) { owner = value; },
    failUpload(fail = true) { rejectUpload = fail; },
    failStorage(key) { rejectStorageKey = key; },
    setNetwork(type) { networkType = type; },
    onUpload(callback) { beforeUpload = callback; },
    actions,
    cloudFiles
  };
}

test('同一账号换设备恢复日记、草稿、照片、回收站和已完成计划，重复恢复去重', async () => {
  const { repo, client, useDevice, useOwner, call } = createFixture();
  const oldPhone = useDevice();
  oldPhone.files.set('/tmp/photo.png', 'photo bytes');
  const published = repo.saveEntry({
    title: '换机纪念',
    content: '今天出门散步了',
    isDraft: false,
    attachments: [
      { id: 'photo', filePath: '/tmp/photo.png', createdAt: Date.now() },
      { id: 'missing', filePath: '/tmp/missing.png', createdAt: Date.now() }
    ]
  });
  repo.saveEntry({ title: '继续写', isDraft: true });
  const removed = repo.saveEntry({ title: '回收站记录', deletedAt: Date.now() });
  repo.saveTask({ title: '完成备份', status: 'completed', completedAt: Date.now() });

  const backup = await client.createCloudBackup(null);
  assert.equal(backup.entryCount, 3);
  assert.equal(backup.taskCount, 1);
  assert.equal(backup.photoCount, 1);
  assert.equal(backup.missingPhotos, 1);

  useOwner('other-owner');
  assert.equal(await client.latestCloudBackup(), null);
  assert.equal((await call({ action: 'readPart', backupId: backup.backupId, partIndex: 0 })).ok, false);
  useOwner('test-owner');
  const newPhone = useDevice();
  assert.deepEqual(await client.restoreCloudBackup(backup), { entries: 3, tasks: 1 });
  const restored = repo.listEntries().find(entry => entry.id === published.id);
  assert.equal(restored.content, '今天出门散步了');
  assert.equal(newPhone.files.get(restored.attachments[0].filePath), 'photo bytes');
  assert.equal(repo.listEntries().some(entry => entry.isDraft), true);
  assert.equal(repo.listEntries(true).some(entry => entry.id === removed.id && entry.deletedAt), true);
  assert.equal(repo.listTasks()[0].status, 'completed');
  repo.saveEntry({ id: restored.id, content: '本机新修改' });
  assert.deepEqual(await client.restoreCloudBackup(backup), { entries: 0, tasks: 0 });
  assert.equal(repo.listEntries().find(entry => entry.id === published.id).content, '本机新修改');
});

test('照片上传失败或云端版本冲突时保留上一份备份', async () => {
  const { repo, client, useDevice, failUpload } = createFixture();
  const device = useDevice();
  repo.saveEntry({ title: '初始记录' });
  const first = await client.createCloudBackup(null);
  const updated = await client.createCloudBackup(first);
  await assert.rejects(client.createCloudBackup(first), /云端已有更新/);
  assert.equal((await client.latestCloudBackup()).backupId, updated.backupId);
  device.files.set('/tmp/photo.png', 'bytes');
  repo.saveEntry({ title: '另一个记录', attachments: [{ id: 'photo', filePath: '/tmp/photo.png', createdAt: 0 }] });
  failUpload();
  await assert.rejects(client.createCloudBackup(updated), /upload failed/);
  assert.equal((await client.latestCloudBackup()).backupId, updated.backupId);
});

test('恢复中途存储写入失败时，本机日记和计划均保留原状', async () => {
  const { repo, client, useDevice, failStorage } = createFixture();
  useDevice();
  repo.saveEntry({ title: '云端的日记' });
  repo.saveTask({ title: '云端的计划' });
  const backup = await client.createCloudBackup(null);
  useDevice();
  repo.saveEntry({ title: '本机日记' });
  repo.saveTask({ title: '本机计划' });
  failStorage('xiaochao.tasks.v1.restore');
  await assert.rejects(client.restoreCloudBackup(backup), /storage quota/);
  assert.deepEqual(repo.listEntries().map(entry => entry.title), ['本机日记']);
  assert.deepEqual(repo.listTasks().map(task => task.title), ['本机计划']);
  failStorage('');
  assert.deepEqual(await client.restoreCloudBackup(backup), { entries: 1, tasks: 1 });
  assert.deepEqual(await client.restoreCloudBackup(backup), { entries: 0, tasks: 0 });
});

test('只清理上一份备份，继续保留当前快照的照片', async () => {
  const { repo, client, useDevice, cloudFiles } = createFixture();
  const device = useDevice();
  device.files.set('/tmp/photo.png', 'photo bytes');
  repo.saveEntry({ title: '照片', attachments: [{ id: 'photo', filePath: '/tmp/photo.png', createdAt: 0 }] });
  const oldBackup = await client.createCloudBackup(null);
  const current = await client.createCloudBackup(oldBackup);
  assert.equal(cloudFiles.size, 2);
  await client.prunePreviousBackup(current);
  assert.equal(cloudFiles.size, 1);
  assert.ok([...cloudFiles.keys()][0].includes(current.backupId));
});

const dayOne = new Date(2026, 11, 5, 9);
const dayTwo = new Date(2026, 11, 6, 9);

test('自动备份默认关闭，只在开启的设备联网时运行，每天最多一次', async () => {
  const { repo, client, automation, useDevice, setNetwork, actions } = createFixture();
  useDevice();
  const record = repo.saveTask({ title: '第一天的计划' });
  assert.equal(automation.automaticBackupEnabled(), false);
  await automation.checkAutomaticBackup(dayOne);
  assert.equal(actions.length, 0);

  automation.setAutomaticBackup(true, null);
  setNetwork('none');
  await automation.checkAutomaticBackup(dayOne);
  assert.equal(actions.length, 0);
  setNetwork('wifi');
  await Promise.all([automation.checkAutomaticBackup(dayOne), automation.checkAutomaticBackup(dayOne)]);
  const first = await client.latestCloudBackup();
  assert.ok(first);
  assert.equal(actions.filter(action => action === 'begin').length, 1);

  repo.saveTask({ id: record.id, title: '修改后的计划' });
  automation.setAutomaticBackup(false);
  automation.setAutomaticBackup(true, first);
  await automation.checkAutomaticBackup(dayOne);
  assert.equal((await client.latestCloudBackup()).backupId, first.backupId);
  await automation.checkAutomaticBackup(dayTwo);
  assert.notEqual((await client.latestCloudBackup()).backupId, first.backupId);
  assert.equal(actions.filter(action => action === 'begin').length, 2);

  useDevice();
  assert.equal(automation.automaticBackupEnabled(), false);
  await automation.checkAutomaticBackup(dayTwo);
  assert.equal(actions.filter(action => action === 'begin').length, 2);
});

test('首次开启时可识别由旧版本上传且没有改动的备份', async () => {
  const { repo, client, automation, useDevice, actions } = createFixture();
  useDevice();
  const record = repo.saveEntry({ title: '旧版本已备份' });
  const previous = await client.createCloudBackup(null);
  automation.setAutomaticBackup(true, previous);
  await automation.checkAutomaticBackup(dayOne);
  assert.equal((await client.latestCloudBackup()).backupId, previous.backupId);
  assert.equal(actions.filter(action => action === 'readPart').length, previous.partCount);
  assert.equal(actions.filter(action => action === 'begin').length, 1);
  repo.saveEntry({ id: record.id, title: '旧版本之后的修改' });
  await automation.checkAutomaticBackup(dayOne);
  assert.notEqual((await client.latestCloudBackup()).backupId, previous.backupId);
});

test('已自动备份的当天仍可手动备份，内容未变时次日跳过', async () => {
  const { repo, client, automation, useDevice, actions } = createFixture();
  useDevice();
  repo.saveEntry({ title: '日记' });
  automation.setAutomaticBackup(true, null);
  await automation.checkAutomaticBackup(dayOne);
  const previous = await client.latestCloudBackup();
  repo.saveTask({ title: '同一天新建的计划' });
  const manual = await automation.manualCloudBackup(previous);
  assert.notEqual(manual.backupId, previous.backupId);
  await automation.checkAutomaticBackup(dayTwo);
  assert.equal((await client.latestCloudBackup()).backupId, manual.backupId);
  assert.equal(actions.filter(action => action === 'begin').length, 2);
});

test('云端由另一台设备更新后，自动备份保留云端版本', async () => {
  const { repo, client, automation, useDevice, actions } = createFixture();
  useDevice();
  repo.saveEntry({ title: '本机的记录' });
  const first = await automation.manualCloudBackup(null);
  automation.setAutomaticBackup(true, first);
  repo.saveEntry({ title: '待自动备份的记录' });
  const updated = await client.createCloudBackup(first);
  await automation.checkAutomaticBackup(dayOne);
  assert.equal((await client.latestCloudBackup()).backupId, updated.backupId);
  assert.match(automation.automaticBackupNote(), /已暂停/);
  assert.equal(actions.filter(action => action === 'begin').length, 2);
});

test('自动上传失败后当天不重复尝试，手动备份仍可重试', async () => {
  const { repo, client, automation, useDevice, failUpload, actions } = createFixture();
  const device = useDevice();
  repo.saveEntry({ title: '上一份备份' });
  const first = await automation.manualCloudBackup(null);
  automation.setAutomaticBackup(true, first);
  device.files.set('/tmp/photo.png', 'test photo');
  repo.saveEntry({ title: '含图日记', attachments: [{ id: 'photo', filePath: '/tmp/photo.png', createdAt: 0 }] });
  failUpload();
  await automation.checkAutomaticBackup(dayOne);
  await automation.checkAutomaticBackup(dayOne);
  assert.equal((await client.latestCloudBackup()).backupId, first.backupId);
  assert.match(automation.automaticBackupNote(), /未完成/);
  assert.equal(actions.filter(action => action === 'begin').length, 2);
  failUpload(false);
  const manual = await automation.manualCloudBackup(first);
  assert.equal(manual.photoCount, 1);
});

test('上传期间的修改仍会在下次允许自动备份时提交', async () => {
  const { repo, client, automation, useDevice, onUpload } = createFixture();
  const device = useDevice();
  device.files.set('/tmp/photo.png', 'test photo');
  const entry = repo.saveEntry({ title: '开始前的日记', attachments: [{ id: 'photo', filePath: '/tmp/photo.png', createdAt: 0 }] });
  onUpload(() => {
    repo.saveEntry({ id: entry.id, title: '期间的修改' });
    onUpload(undefined);
  });
  automation.setAutomaticBackup(true, null);
  await automation.checkAutomaticBackup(dayOne);
  const first = await client.latestCloudBackup();
  await automation.checkAutomaticBackup(dayTwo);
  assert.notEqual((await client.latestCloudBackup()).backupId, first.backupId);
});

test('自动上传过程中关闭开关，保留原来的云端备份', async () => {
  const { repo, client, automation, useDevice, onUpload } = createFixture();
  const device = useDevice();
  repo.saveEntry({ title: '已在云端的日记' });
  const original = await automation.manualCloudBackup(null);
  device.files.set('/tmp/photo.png', 'test photo');
  repo.saveEntry({ title: '带图片的新日记', attachments: [{ id: 'photo', filePath: '/tmp/photo.png', createdAt: 0 }] });
  automation.setAutomaticBackup(true, original);
  onUpload(() => automation.setAutomaticBackup(false));
  await automation.checkAutomaticBackup(dayOne);
  assert.equal(automation.automaticBackupEnabled(), false);
  assert.equal((await client.latestCloudBackup()).backupId, original.backupId);
});
