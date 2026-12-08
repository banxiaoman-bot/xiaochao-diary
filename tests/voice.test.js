const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');

const root = path.resolve(__dirname, '..');
const sample = Buffer.from('mock audio').toString('base64');
const testAppId = 'test-app';
const reviewKey = 'xiaochao.voice-review.v1';

function createBackend(env = {}) {
  let owner = 'test-owner';
  let appId = testAppId;
  let providerError;
  let mimoResponse = { statusCode: 200, body: { choices: [{ message: { content: ' 今天在公园散步。 ' } }] } };
  const requests = [];
  const mimoRequests = [];
  const backend = { exports: {} };
  const sdk = {
    asr: {
      v20190614: {
        Client: class {
          async SentenceRecognition(request) {
            requests.push(request);
            if (providerError) throw providerError;
            return { Result: ' 今天喝了汤。 ' };
          }
        }
      }
    }
  };
  const mockHttps = {
    request(options, callback) {
      let body = '';
      return {
        setTimeout() {},
        on() {},
        write(chunk) { body += String(chunk); },
        end() {
          mimoRequests.push({
            url: `${options.protocol}//${options.hostname}${options.path}`,
            headers: options.headers,
            body: JSON.parse(body)
          });
          const listeners = {};
          const res = {
            statusCode: mimoResponse.statusCode,
            on(event, fn) { listeners[event] = fn; }
          };
          callback(res);
          listeners.data?.(Buffer.from(JSON.stringify(mimoResponse.body)));
          listeners.end?.();
        }
      };
    }
  };
  const cloud = { init() {}, getWXContext: () => owner ? { OPENID: owner, APPID: appId } : {} };
  const source = fs.readFileSync(path.join(root, 'cloudfunctions/diaryVoice/index.js'), 'utf8');
  new Function('require', 'exports', 'process', source)(
    id => id === 'wx-server-sdk' ? cloud : id === 'https' ? mockHttps : id === 'tencentcloud-sdk-nodejs-asr' ? sdk : require(id),
    backend.exports,
    { env: { ALLOWED_APPID: testAppId, ...env } }
  );
  const context = {
    TENCENTCLOUD_SECRETID: 'mock-id',
    TENCENTCLOUD_SECRETKEY: 'mock-key',
    TENCENTCLOUD_SESSIONTOKEN: 'mock-token'
  };
  return {
    invoke: (data, hasRole = true) => backend.exports.main(data, hasRole ? context : {}),
    requests,
    mimoRequests,
    setOwner: value => { owner = value; },
    setAppId: value => { appId = value; },
    setError: code => { providerError = { code }; },
    setMimoResponse: (statusCode, body) => { mimoResponse = { statusCode, body }; }
  };
}

function createVoicePanel(storage = new Map()) {
  const backend = createBackend();
  const released = [];
  const readPaths = [];
  const cloudActions = [];
  const navigation = [];
  const calendarRequests = [];
  const repeatCalendarRequests = [];
  const modals = [];
  const toasts = [];
  let reminderService;
  let subscriptionRequests = 0;
  let subscriptionResult = 'accept';
  let authorizationSettingsOpened = 0;
  let confirmModal = true;
  let allowMicrophone = true;
  let authorizeHook;
  let diaryShareService;
  let transcribeError;
  let failedWrite;
  let failedRemove;
  let recordingStarts = 0;
  let startListener;
  let stopListener;
  let closed = false;

  const recorder = {
    onStart(listener) { startListener = listener; },
    onStop(listener) { stopListener = listener; },
    onError() {},
    onInterruptionBegin() {},
    start(options) {
      assert.equal(options.format, 'mp3');
      assert.equal(options.duration, 60000);
      recordingStarts += 1;
      startListener();
    },
    stop() {
      const tempFilePath = recordingStarts === 1 ? 'mock-recording.mp3' : `mock-recording-${recordingStarts}.mp3`;
      stopListener({ tempFilePath, duration: 1000, fileSize: 10 });
    }
  };
  const wx = {
    cloud: {
      init() {},
      async callFunction({ name, data }) {
        if (name === 'diaryShare' && diaryShareService) return { result: await diaryShareService(data) };
        if (name === 'reminderService' && reminderService) {
          return { result: await reminderService(data) };
        }
        assert.equal(name, 'diaryVoice');
        cloudActions.push(data.action);
        if (data.action === 'transcribe' && transcribeError) throw transcribeError;
        return { result: await backend.invoke(data) };
      }
    },
    async authorize({ scope }) {
      assert.equal(scope, 'scope.record');
      if (authorizeHook) await authorizeHook();
      if (!allowMicrophone) throw new Error('denied');
    },
    getRecorderManager: () => recorder,
    getFileSystemManager: () => ({
      readFile({ filePath, success }) {
        readPaths.push(filePath);
        success({ data: sample });
      },
      unlink({ filePath }) { released.push(filePath); }
    }),
    getStorageSync: key => structuredClone(storage.get(key) ?? ''),
    setStorageSync(key, value) {
      if (key === failedWrite) throw new Error('storage write failed');
      storage.set(key, structuredClone(value));
    },
    removeStorageSync(key) {
      if (key === failedRemove) throw new Error('storage remove failed');
      storage.delete(key);
    },
    canIUse: name => ['addPhoneCalendar', 'addPhoneRepeatCalendar'].includes(name),
    addPhoneCalendar(options) { calendarRequests.push(options); },
    addPhoneRepeatCalendar(options) { repeatCalendarRequests.push(options); },
    showModal(options) {
      modals.push(options);
      options.success?.({ confirm: confirmModal, cancel: !confirmModal });
    },
    showToast(options) { toasts.push(options); },
    chooseMedia({ fail }) { fail({ errMsg: 'chooseMedia:fail auth deny' }); },
    getApiCategory: () => 'chatTool',
    getChatToolInfo({ success }) { success({ cloudID: 'wechat-room-proof' }); },
    openSetting({ withSubscriptions, success }) {
      assert.equal(withSubscriptions, true);
      authorizationSettingsOpened++;
      success({ subscriptionsSetting: { mainSwitch: subscriptionResult !== 'disabled' } });
    },
    navigateTo({ url }) { navigation.push(url); },
    redirectTo({ url }) { navigation.push(url); }
  };

  const modules = new Map();
  const components = new Map();
  const pages = new Map();
  let app;
  function load(file) {
    if (file.endsWith(path.join('config', 'cloud.ts'))) return { CLOUD_ENV_ID: 'test-env', REMINDER_TEMPLATE_ID: 'test-template' };
    if (file.endsWith(path.join('share-chat', 'cloud-config.ts'))) return { CLOUD_ENV_ID: 'test-env' };
    if (modules.has(file)) return modules.get(file).exports;
    const module = { exports: {} };
    modules.set(file, module);
    const compiled = ts.transpileModule(fs.readFileSync(file, 'utf8'), {
      compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS }
    }).outputText;
    new Function('require', 'module', 'exports', 'wx', 'Component', 'Page', 'App', compiled)(
      id => load(path.resolve(path.dirname(file), id + '.ts')), module, module.exports, wx,
      value => components.set(file, value), value => pages.set(file, value), value => { app = value; }
    );
    return module.exports;
  }
  const voiceSheetFile = path.join(root, 'miniprogram/components/voice-sheet/index.ts');
  load(voiceSheetFile);
  const spec = components.get(voiceSheetFile);
  const panel = {
    ...spec.methods,
    data: structuredClone(spec.data),
    setData(values) { Object.assign(this.data, values); },
    triggerEvent(event) {
      assert.equal(event, 'close');
      closed = true;
      spec.lifetimes.detached.call(this);
    }
  };
  spec.lifetimes.attached.call(panel);
  return {
    panel, backend, released, readPaths, cloudActions, navigation, calendarRequests, repeatCalendarRequests, modals, toasts,
    setDiaryShareService(handler) { diaryShareService = handler; },
    enableSharePhotoFiles(photos) {
      const fs = wx.getFileSystemManager();
      const previews = [];
      wx.env = { USER_DATA_PATH: '/local' };
      wx.getFileSystemManager = () => ({ ...fs,
        readFileSync(filePath) { return photos.get(filePath); },
        writeFileSync(filePath, data) { photos.set(filePath, data); },
        accessSync() {}, mkdirSync() {}, readdirSync() { return []; },
        copyFileSync(src, dst) { photos.set(dst, photos.get(src)); },
        unlinkSync(filePath) { photos.delete(filePath); }
      });
      let sourcePath;
      const canvas = {
        createImage: () => ({ width: 640, height: 480, set src(path) {
          sourcePath = path;
          if (photos.has(path)) this.onload();
          else this.onerror();
        } }),
        getContext: () => ({ fillRect() {}, drawImage() {} })
      };
      wx.createSelectorQuery = () => ({ select: () => ({ node: callback => ({ exec: () => callback({ node: canvas }) }) }) });
      wx.canvasToTempFilePath = ({ success }) => {
        const tempFilePath = sourcePath + '.compressed';
        photos.set(tempFilePath, photos.get(sourcePath));
        success({ tempFilePath });
      };
      wx.previewImage = request => previews.push(request);
      return previews;
    },
    setReminderService(handler) {
      reminderService = handler;
      wx.requestSubscribeMessage = ({ tmplIds: [id], success, fail }) => {
        subscriptionRequests++;
        if (subscriptionResult === 'disabled') fail({ errCode: 20004 });
        else success({ [id]: subscriptionResult });
      };
    },
    setSubscriptionResult: value => { subscriptionResult = value; },
    subscriptionRequests: () => subscriptionRequests,
    authorizationSettingsOpened: () => authorizationSettingsOpened,
    repo: load(path.join(root, 'miniprogram/services/repository.ts')).repository,
    showApp() {
      load(path.join(root, 'miniprogram/app.ts'));
      app.onShow();
    },
    openPage(name, options = {}) {
      const file = path.join(root, 'miniprogram/pages', name, 'index.ts');
      load(file);
      const spec = pages.get(file);
      const page = {
        ...spec,
        data: structuredClone(spec.data),
        setData(values) { Object.assign(this.data, values); }
      };
      page.onLoad?.(options);
      page.onShow?.();
      return page;
    },
    openEditor(entryId) {
      const file = path.join(root, 'miniprogram/components/note-editor/index.ts');
      load(file);
      const spec = components.get(file);
      const editor = {
        ...spec.methods,
        properties: { entryId },
        data: structuredClone(spec.data),
        createSelectorQuery() { return wx.createSelectorQuery(); },
        setData(values) { Object.assign(this.data, values); },
        triggerEvent(event) { assert.equal(event, 'close'); }
      };
      spec.lifetimes.attached.call(editor);
      return editor;
    },
    extractVoicePlans(text, now) {
      return load(path.join(root, 'miniprogram/utils/voice-plans.ts')).extractVoicePlans(text, now);
    },
    openPlans() {
      panel.openPlans();
      assert.equal(panel.data.reviewingPlans, true);
      const file = path.join(root, 'miniprogram/components/voice-plan-review/index.ts');
      load(file);
      const planSpec = components.get(file);
      const plan = {
        ...planSpec.methods,
        properties: { reviewId: panel.data.planReviewId, text: panel.data.text },
        data: structuredClone(planSpec.data),
        setData(values) { Object.assign(this.data, values); },
        triggerEvent(event) {
          assert.equal(event, 'close');
          panel.closePlans();
        }
      };
      planSpec.lifetimes.attached.call(plan);
      return plan;
    },
    isClosed: () => closed,
    hide: () => spec.pageLifetimes.hide.call(panel),
    recordingStarts: () => recordingStarts,
    setModalConfirm: confirm => { confirmModal = confirm; },
    denyMicrophone: () => { allowMicrophone = false; },
    setAuthorizeHook: hook => { authorizeHook = hook; },
    failTranscribe: fail => { transcribeError = fail ? new Error('network error') : null; },
    failStorageWrite: key => { failedWrite = key; },
    failStorageRemove: key => { failedRemove = key; }
  };
}

function settle() {
  return new Promise(resolve => setImmediate(resolve));
}

test('云函数要求微信登录，验证录音参数，并报告未配置或服务未开通', async () => {
  const { invoke, requests, setOwner, setError } = createBackend();
  assert.deepEqual(await invoke({ action: 'status' }, false), { ok: true, configured: false });
  assert.equal((await invoke({ action: 'transcribe', audio: 'invalid#' })).ok, false);
  assert.equal((await invoke({ action: 'transcribe', audio: Buffer.alloc(513 * 1024).toString('base64') })).ok, false);
  setOwner('');
  assert.equal((await invoke({ action: 'transcribe', audio: sample })).ok, false);
  assert.equal(requests.length, 0);
  setOwner('test-owner');
  assert.deepEqual(await invoke({ action: 'transcribe', audio: sample }), { ok: true, text: '今天喝了汤。' });
  assert.equal(requests[0].DataLen, 10);
  assert.equal(requests[0].VoiceFormat, 'mp3');
  setError('FailedOperation.UserNotRegistered');
  assert.match((await invoke({ action: 'transcribe', audio: sample })).message, /尚未开通/);
});

test('重开语音可恢复转写和手动校对的内容，存为私密草稿后清除暂存', async () => {
  const storage = new Map();
  const { panel, repo, released, isClosed } = createVoicePanel(storage);
  await settle();
  assert.equal(panel.data.serviceReady, true);
  await panel.startRecording();
  assert.equal(panel.data.mode, 'recording');
  panel.stopRecording();
  await settle();
  assert.equal(panel.data.mode, 'review');
  assert.equal(panel.data.text, '今天喝了汤。');
  assert.equal(panel.data.title, '今天喝了汤');
  assert.equal(repo.listEntries().length, 0);
  assert.equal(storage.get(reviewKey).text, '今天喝了汤。');
  panel.close();
  assert.equal(isClosed(), true);

  const second = createVoicePanel(storage);
  assert.equal(second.panel.data.mode, 'review');
  assert.equal(second.panel.data.resumedReview, true);
  assert.equal(second.panel.data.text, '今天喝了汤。');
  assert.deepEqual(second.cloudActions, []);
  second.panel.editText({ detail: { value: '今天喝了排骨汤，味道很好。' } });
  assert.equal(second.panel.data.title, '今天喝了排骨汤');
  assert.equal(storage.get(reviewKey).text, '今天喝了排骨汤，味道很好。');
  second.panel.close();

  const third = createVoicePanel(storage);
  assert.equal(third.panel.data.text, '今天喝了排骨汤，味道很好。');
  assert.equal(third.panel.data.title, '今天喝了排骨汤');
  third.panel.saveDraft();
  assert.equal(third.isClosed(), true);
  assert.equal(storage.has(reviewKey), false);
  const [entry] = third.repo.listEntries();
  assert.equal(entry.content, '今天喝了排骨汤，味道很好。');
  assert.equal(entry.title, '今天喝了排骨汤');
  assert.equal(entry.isDraft, true);
  assert.equal(entry.visibility, 'private');
  assert.deepEqual(entry.attachments, []);
  assert.deepEqual(released, ['mock-recording.mp3']);
  assert.equal(createVoicePanel(storage).panel.data.mode, 'ready');
});

test('草稿箱先列出本机语音及手写草稿，打开指定草稿后能继续编辑', () => {
  const pending = { id: 'voice-draft/pending', text: '在窗边写了几句。\n\n这段文字来自语音。', manualTitle: '窗边小记' };
  const storage = new Map([[reviewKey, pending], ['xiaochao.active-storage.v1', '.restore']]);
  const voice = createVoicePanel(storage);
  voice.openPage('profile').openDraft();
  assert.equal(voice.navigation.pop(), '/pages/drafts/index');
  const draftBox = voice.openPage('drafts');
  assert.deepEqual(draftBox.data.drafts, []);

  voice.panel.saveDraft();
  draftBox.onShow();
  assert.deepEqual(draftBox.data.drafts.map(draft => draft.id), [pending.id]);
  for (let i = 0; i < 7; i += 1) voice.repo.saveEntry({ title: `手写草稿 ${i}` });
  voice.repo.saveEntry({ title: '已珍藏', isDraft: false });
  const deleted = voice.repo.saveEntry({ title: '已删除', deletedAt: Date.now() });
  draftBox.onShow();
  assert.equal(draftBox.data.drafts.length, 8);
  assert.ok(!draftBox.data.drafts.some(draft => draft.id === deleted.id));
  const row = draftBox.data.drafts.find(draft => draft.id === pending.id);
  assert.equal(row.title, '窗边小记');
  assert.equal(row.preview, '在窗边写了几句。 这段文字来自语音。');

  draftBox.editDraft({ currentTarget: { dataset: { id: row.id } } });
  assert.equal(voice.navigation.pop(), '/pages/editor/index?id=voice-draft%2Fpending');
  const editorPage = voice.openPage('editor', { id: 'voice-draft%2Fpending' });
  const editor = voice.openEditor(editorPage.data.entryId);
  assert.equal(editor.data.content, pending.text);
  editor.onContent({ detail: { value: pending.text + ' 接着写完了。' } });
  editor.close();
  draftBox.onShow();
  assert.equal(voice.repo.listEntries().find(entry => entry.id === pending.id).isDraft, true);
  assert.match(draftBox.data.drafts.find(draft => draft.id === pending.id).preview, /接着写完了/);
  editor.saveEntry();
  draftBox.onShow();
  assert.equal(draftBox.data.drafts.length, 7);
  assert.ok(!draftBox.data.drafts.some(draft => draft.id === pending.id));

  voice.openPage('editor', { drafts: 'true' });
  assert.equal(voice.navigation.pop(), '/pages/drafts/index');
});

test('周复盘按本地周跨年汇总，点日记标题打开原记录', t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(2026, 11, 31, 14) });
  const voice = createVoicePanel();
  voice.openPage('profile').openReminders();
  assert.equal(voice.navigation.pop(), '/pages/weekly-review/index');

  voice.repo.saveTask({ title: '跨周交报告', taskDate: '2026-12-27', status: 'completed', completedAt: new Date(2026, 11, 28, 9).getTime() });
  voice.repo.saveTask({ title: '上周完成', taskDate: '2026-12-28', status: 'completed', completedAt: new Date(2026, 11, 27, 23, 59).getTime() });
  voice.repo.saveTask({ title: '跨年待办', taskDate: '2027-01-03' });
  voice.repo.saveTask({ title: '下周待办', taskDate: '2027-01-04' });
  voice.repo.saveTask({ title: '本周跳过', taskDate: '2026-12-30', status: 'skipped' });
  voice.repo.saveTask({ title: '已移到回收站', taskDate: '2026-12-31', deletedAt: Date.now() });
  const published = voice.repo.saveEntry({ title: '年末小记', content: '这里是原来的正文。', entryDate: '2026-12-31', isDraft: false });
  voice.repo.saveEntry({ title: '未完成草稿', entryDate: '2026-12-31', isDraft: true });
  voice.repo.saveEntry({ title: '上周日记', entryDate: '2026-12-27', isDraft: false });
  voice.repo.saveEntry({ title: '已删除日记', entryDate: '2026-12-29', isDraft: false, deletedAt: Date.now() });

  const review = voice.openPage('weekly-review');
  assert.deepEqual([review.data.start, review.data.end], ['2026-12-28', '2027-01-03']);
  assert.deepEqual(review.data.groups.map(group => [group.status, group.items.map(item => item.title)]), [
    ['completed', ['跨周交报告']], ['pending', ['跨年待办']], ['skipped', ['本周跳过']]
  ]);
  assert.deepEqual(review.data.journals.map(item => item.id), [published.id]);
  review.openDiary({ currentTarget: { dataset: { id: published.id } } });
  assert.equal(voice.navigation.pop(), `/pages/editor/index?id=${published.id}`);
  assert.equal(voice.openEditor(published.id).data.content, published.content);

  t.mock.timers.setTime(new Date(2027, 0, 4, 9).getTime());
  review.onShow();
  assert.deepEqual([review.data.start, review.data.end], ['2027-01-04', '2027-01-10']);
  assert.deepEqual(review.data.groups.flatMap(group => group.items.map(item => item.title)), ['下周待办']);
});

test('同一周的复盘草稿只创建一次，保留续写、发布和回收站状态', t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(2026, 11, 6, 10) });
  const voice = createVoicePanel();
  voice.repo.saveTask({ title: '睡前阅读', taskDate: '2026-12-05', status: 'completed', completedAt: Date.now() });
  const review = voice.openPage('weekly-review');
  assert.deepEqual([review.data.start, review.data.end], ['2026-11-30', '2026-12-06']);
  voice.failStorageWrite('xiaochao.entries.v1');
  review.writeReview();
  assert.equal(voice.repo.listEntries().length, 0);
  assert.equal(voice.navigation.length, 0);

  voice.failStorageWrite(undefined);
  review.writeReview();
  review.writeReview();
  const [draft] = voice.repo.listEntries();
  const editorUrl = `/pages/editor/index?id=${draft.id}`;
  assert.deepEqual(voice.navigation, [editorUrl]);
  assert.equal(draft.isDraft, true);
  assert.equal(draft.visibility, 'private');
  assert.match(draft.content, /睡前阅读/);
  assert.match(draft.content, /这一周的感受\n\n下周想做的事/);

  const editor = voice.openEditor(draft.id);
  editor.onContent({ detail: { value: '这一周我写下了想留下的事。' } });
  editor.close();
  assert.equal(voice.openPage('drafts').data.drafts[0].id, draft.id);
  review.onShow();
  assert.equal(review.data.draftLabel, '继续写复盘');
  review.writeReview();
  assert.equal(voice.navigation.at(-1), editorUrl);
  assert.equal(voice.repo.listEntries().length, 1);
  assert.equal(voice.repo.listEntries()[0].content, '这一周我写下了想留下的事。');

  editor.saveEntry();
  review.onShow();
  assert.equal(review.data.draftLabel, '查看周复盘');
  assert.equal(review.data.journals.length, 0);
  review.writeReview();
  assert.equal(voice.navigation.at(-1), editorUrl);
  assert.equal(voice.repo.listEntries()[0].isDraft, false);

  voice.repo.removeEntry(draft.id);
  review.onShow();
  assert.equal(review.data.draftLabel, '去回收站找复盘');
  review.writeReview();
  assert.equal(voice.navigation.at(-1), '/pages/recycle-bin/index');
  assert.deepEqual(voice.repo.listEntries(), []);
});

test('手动标题与校对的正文一起恢复，保存时优先使用手动标题', () => {
  const storage = new Map([[reviewKey, { id: 'voice-entry-pending', text: '下班去公园，回家煮了汤。' }]]);
  const { panel } = createVoicePanel(storage);
  assert.equal(panel.data.title, '下班去公园');
  panel.editTitle({ detail: { value: '周末小记' } });
  panel.editText({ detail: { value: '和朋友去公园，回家煮了汤。' } });
  assert.equal(panel.data.title, '周末小记');
  panel.close();

  const reopened = createVoicePanel(storage);
  assert.equal(reopened.panel.data.title, '周末小记');
  assert.equal(reopened.panel.data.text, '和朋友去公园，回家煮了汤。');
  assert.equal(reopened.panel.data.automaticTitle, '和朋友去公园');
  assert.deepEqual(reopened.cloudActions, []);
  reopened.panel.saveDraft();
  const [entry] = reopened.repo.listEntries();
  assert.equal(entry.title, '周末小记');
  assert.equal(entry.content, '和朋友去公园，回家煮了汤。');
  assert.equal(storage.has(reviewKey), false);
});

test('可以恢复自动标题，空白手动标题按短标题保存', () => {
  const shortTitle = '一二三四五六七八九十甲乙丙丁戊己庚🌱';
  const storage = new Map([[reviewKey, {
    id: 'voice-entry-pending',
    text: `……，${shortTitle}后面还有内容。`,
    manualTitle: '我的标题'
  }]]);
  const { panel, repo } = createVoicePanel(storage);
  panel.useAutomaticTitle();
  assert.equal(panel.data.title, shortTitle);
  assert.equal(panel.data.hasManualTitle, false);
  panel.editTitle({ detail: { value: '  ' } });
  panel.saveDraft();
  assert.equal(repo.listEntries()[0].title, shortTitle);
});

test('草稿保存失败时保留暂存，保存成功但清理失败时重开不会重复草稿', () => {
  const pending = { id: 'voice-entry-pending', text: '想记下这件事。' };
  const storage = new Map([[reviewKey, pending]]);
  const voice = createVoicePanel(storage);
  voice.failStorageWrite('xiaochao.entries.v1');
  voice.panel.saveDraft();
  assert.equal(voice.isClosed(), false);
  assert.match(voice.panel.data.message, /草稿未保存/);
  assert.deepEqual(storage.get(reviewKey), pending);
  assert.equal(voice.repo.listEntries().length, 0);

  voice.failStorageWrite(undefined);
  voice.failStorageRemove(reviewKey);
  voice.panel.saveDraft();
  assert.equal(voice.isClosed(), true);
  assert.deepEqual(storage.get(reviewKey), pending);
  const reopened = createVoicePanel(storage);
  assert.equal(reopened.panel.data.mode, 'ready');
  assert.equal(storage.has(reviewKey), false);
  assert.deepEqual(reopened.repo.listEntries().map(entry => entry.id), [pending.id]);
});

test('重新录音被取消时，重开可以继续校对原来的文字', async () => {
  const pending = { id: 'voice-entry-pending', text: '想记下这件事。' };
  const storage = new Map([[reviewKey, pending]]);
  const voice = createVoicePanel(storage);
  voice.panel.rerecord();
  await settle();
  assert.equal(voice.panel.data.serviceReady, true);
  await voice.panel.startRecording();
  voice.panel.close();
  assert.deepEqual(storage.get(reviewKey), pending);
  assert.equal(createVoicePanel(storage).panel.data.text, pending.text);
});

test('续录只追加成功的一段，退出重开后保存为同一篇草稿', async () => {
  const storage = new Map();
  const voice = createVoicePanel(storage);
  const { panel } = voice;
  await settle();
  await panel.startRecording();
  panel.stopRecording();
  await settle();
  panel.editText({ detail: { value: '下午去公园散了步。' } });
  panel.editTitle({ detail: { value: '周末散步' } });
  const originalReview = storage.get(reviewKey);

  await panel.continueRecording();
  assert.equal(panel.data.mode, 'recording');
  assert.equal(panel.data.continuing, true);
  assert.equal(voice.recordingStarts(), 2);
  voice.failTranscribe(true);
  panel.stopRecording();
  await settle();
  assert.equal(panel.data.canRetry, true);
  assert.deepEqual(storage.get(reviewKey), originalReview);
  assert.deepEqual(voice.released, ['mock-recording.mp3']);

  voice.failTranscribe(false);
  await panel.runTranscription();
  assert.equal(panel.data.mode, 'review');
  assert.equal(panel.data.continuing, false);
  assert.equal(panel.data.text, '下午去公园散了步。\n\n今天喝了汤。');
  assert.equal(panel.data.title, '周末散步');
  assert.equal(voice.recordingStarts(), 2);
  assert.deepEqual(voice.readPaths, ['mock-recording.mp3', 'mock-recording-2.mp3', 'mock-recording-2.mp3']);
  assert.deepEqual(voice.released, ['mock-recording.mp3', 'mock-recording-2.mp3']);
  assert.equal(voice.repo.listEntries().length, 0);
  panel.close();

  const reopened = createVoicePanel(storage);
  assert.equal(reopened.panel.data.text, '下午去公园散了步。\n\n今天喝了汤。');
  assert.equal(reopened.panel.data.title, '周末散步');
  assert.deepEqual(reopened.cloudActions, []);
  reopened.panel.saveDraft();
  const drafts = reopened.repo.listEntries();
  assert.equal(drafts.length, 1);
  assert.equal(drafts[0].id, originalReview.id);
  assert.equal(drafts[0].title, '周末散步');
  assert.equal(drafts[0].content, '下午去公园散了步。\n\n今天喝了汤。');
  assert.equal(drafts[0].isDraft, true);
  assert.equal(storage.has(reviewKey), false);
});

test('恢复后还能继续录多段，取消尚未结束的续录会保留已转写内容', async () => {
  const pending = { id: 'voice-entry-pending', text: '早上去散步。\n\n下午读了书。' };
  const storage = new Map([[reviewKey, pending]]);
  const voice = createVoicePanel(storage);
  await voice.panel.continueRecording();
  assert.equal(voice.panel.data.mode, 'recording');
  assert.deepEqual(voice.cloudActions, ['status']);
  voice.panel.returnToReview();
  await settle();
  assert.equal(voice.panel.data.mode, 'review');
  assert.equal(voice.panel.data.text, pending.text);
  assert.deepEqual(storage.get(reviewKey), pending);
  assert.deepEqual(voice.cloudActions, ['status']);

  await voice.panel.continueRecording();
  voice.panel.stopRecording();
  await settle();
  assert.equal(voice.panel.data.text, `${pending.text}\n\n今天喝了汤。`);
});

test('检查转写服务时退出前台，续录会返回校对且不会延迟开启麦克风', async () => {
  const pending = { id: 'voice-entry-pending', text: '早上去散步。' };
  const voice = createVoicePanel(new Map([[reviewKey, pending]]));
  const starting = voice.panel.continueRecording();
  assert.equal(voice.panel.data.checkingService, true);
  voice.hide();
  await starting;
  assert.equal(voice.recordingStarts(), 0);
  assert.equal(voice.panel.data.mode, 'review');
  assert.equal(voice.panel.data.text, pending.text);
});

test('本机提取支持中文时刻、日期和逗号分隔的待办，并跳过已做和含糊的句子', () => {
  const { extractVoicePlans } = createVoicePanel();
  const now = new Date(2026, 11, 6, 10);
  const text = [
    '今天喝了排骨汤，明天下午三点给张老师发方案。',
    '后天9点半，交报告。下周三上午九点半开会。１２月１０号 １８：３０前取快递。',
    '12月11日买牛奶。明晚七点半去健身。大后天记得下午3点给妈妈打电话。',
    '昨天下午三点去公园。今天下午三点打了电话。明天不交报告。',
    '改天给妈妈打电话。明天下午有空。今天上午去打球了。2026年2月30日交表。明天25:00发邮件。'
  ].join('\n');
  const plans = extractVoicePlans(text, now).map(({ title, taskDate, time }) => [title, taskDate, time]);
  assert.deepEqual(plans, [
    ['给张老师发方案', '2026-12-07', '15:00'],
    ['交报告', '2026-12-08', '09:30'],
    ['开会', '2026-12-09', '09:30'],
    ['取快递', '2026-12-10', '18:30'],
    ['买牛奶', '2026-12-11', ''],
    ['去健身', '2026-12-07', '19:30'],
    ['给妈妈打电话', '2026-12-09', '15:00']
  ]);
});

test('识别没有具体钟点的口语时段，容忍停顿和重复起句', () => {
  const { extractVoicePlans } = createVoicePanel();
  const now = new Date(2026, 11, 6, 10);
  const expected = [
    ['去打羽毛球', '2026-12-06', '晚上', ''],
    ['去医院看病', '2026-12-07', '上午', '']
  ];
  for (const [sample, first] of [
    ['今天晚上，我要去，今天晚上，我要去打羽毛球。明天上午，我要去医院看病。', expected[0]],
    ['嗯，今天晚上我要去打羽毛球，明天上午的话，我要去医院看病。', expected[0]],
    ['嗯今天晚上，我要去，打羽毛球。明天上午的话，我要去医院看病。', ['打羽毛球', '2026-12-06', '晚上', '']]
  ]) {
    const plans = extractVoicePlans(sample, now).map(({ title, taskDate, timePeriod, time }) => [title, taskDate, timePeriod, time]);
    assert.deepEqual(plans, [first, expected[1]]);
  }
});

test('确认时可以保留时段，也可以填写精确时间，未填钟点的计划不创建定时提醒', () => {
  const storage = new Map([[reviewKey, { id: 'voice-period-test', text: '今晚打羽毛球。明天上午去取快递。' }]]);
  const voice = createVoicePanel(storage);
  const plans = voice.openPlans();
  assert.deepEqual(plans.data.suggestions.map(item => [item.timePeriod, item.time]), [['晚上', ''], ['上午', '']]);

  const target = { currentTarget: { dataset: { index: 1 } } };
  plans.editTime({ ...target, detail: { value: '10:30' } });
  plans.addSelectedPlans();
  const [evening, timed] = voice.repo.listTasks();
  assert.equal(evening.timePeriod, '晚上');
  assert.equal(evening.dueAt, null);
  assert.equal(evening.remindAt, null);
  assert.equal(evening.reminderStatus, 'unset');
  assert.equal(timed.timePeriod, '');
  assert.equal(timed.dueAt, new Date(`${timed.taskDate}T10:30:00`).getTime());
  assert.equal(plans.data.suggestions[1].time, '10:30');
  plans.close();
  const reopened = voice.openPlans();
  assert.equal(reopened.data.suggestions[0].timePeriod, '晚上');
  assert.equal(reopened.data.suggestions[0].added, true);
});

test('以校对后的正文批量确认勾选项，重开不重复添加，日记正文完整保存', () => {
  const storage = new Map([[reviewKey, { id: 'voice-entry-pending', text: '原先的转写文本。', manualTitle: '周末小记' }]]);
  const voice = createVoicePanel(storage);
  const text = '今天喝了排骨汤。明天下午三点给张老师发方案，后天早上八点交报告。大后天上午去取快递。';
  voice.panel.editText({ detail: { value: text } });
  const plans = voice.openPlans();
  const [first, second, third] = plans.data.suggestions;
  assert.equal(plans.data.selectedCount, 3);
  assert.equal(plans.data.hasPending, true);
  assert.equal(plans.data.suggestions[0].title, '给张老师发方案');
  assert.equal(plans.data.suggestions[0].time, '15:00');
  assert.equal(voice.repo.listTasks().length, 0);
  assert.deepEqual(voice.cloudActions, []);

  plans.changeSelection({ detail: { value: [] } });
  plans.addSelectedPlans();
  assert.equal(plans.data.selectedCount, 0);
  assert.equal(voice.repo.listTasks().length, 0);
  plans.changeSelection({ detail: { value: [first.requestId, second.requestId] } });

  const target = { currentTarget: { dataset: { index: 0 } } };
  plans.editTitle({ ...target, detail: { value: ' 给张老师发修订版方案 ' } });
  plans.editDate({ ...target, detail: { value: '2027-01-03' } });
  plans.editTime({ ...target, detail: { value: '16:30' } });

  plans.addSelectedPlans();
  plans.addSelectedPlans();
  const saved = voice.repo.listTasks();
  assert.equal(saved.length, 2);
  const task = saved.find(item => item.clientRequestId === first.requestId);
  assert.equal(task.title, '给张老师发修订版方案');
  assert.equal(task.taskDate, '2027-01-03');
  assert.equal(task.dueAt, new Date(2027, 0, 3, 16, 30).getTime());
  assert.equal(task.reminderStatus, 'pending-authorization');
  assert.equal(saved.find(item => item.clientRequestId === second.requestId).title, '交报告');
  assert.deepEqual(plans.data.suggestions.map(item => [item.added, item.selected]), [[true, false], [true, false], [false, false]]);
  assert.equal(plans.data.selectedCount, 0);
  plans.close();
  voice.panel.close();

  const reopened = createVoicePanel(storage);
  const again = reopened.openPlans();
  assert.deepEqual(again.data.suggestions.map(item => [item.added, item.selected]), [[true, false], [true, false], [false, true]]);
  assert.equal(again.data.suggestions[0].time, '16:30');
  again.addSelectedPlans();
  assert.equal(reopened.repo.listTasks().length, 3);
  assert.equal(reopened.repo.listTasks().find(item => item.clientRequestId === third.requestId).title, '去取快递');
  assert.equal(again.data.hasPending, false);
  again.close();
  reopened.panel.saveDraft();
  const [entry] = reopened.repo.listEntries();
  assert.equal(entry.content, text);
  assert.equal(entry.title, '周末小记');
  assert.equal(entry.isDraft, true);
});

test('先校验整个勾选批次，保存失败可重试，另一面板已提交的待办只写一次', () => {
  const pending = { id: 'voice-batch-retry', text: '明天上午去取快递。后天晚上八点打球。' };
  const storage = new Map([[reviewKey, pending]]);
  const voice = createVoicePanel(storage);
  const plans = voice.openPlans();
  const stale = createVoicePanel(storage).openPlans();
  const taskKey = 'xiaochao.tasks.v1';
  const second = { currentTarget: { dataset: { index: 1 } } };
  plans.editTitle({ ...second, detail: { value: ' ' } });
  plans.addSelectedPlans();
  assert.match(plans.data.message, /内容/);
  assert.equal(storage.has(taskKey), false);
  plans.editTitle({ ...second, detail: { value: '打球' } });
  plans.editDate({ ...second, detail: { value: '2027-02-30' } });
  plans.addSelectedPlans();
  assert.match(plans.data.message, /日期/);
  assert.equal(storage.has(taskKey), false);
  plans.editDate({ ...second, detail: { value: '2027-03-02' } });
  voice.failStorageWrite(taskKey);
  plans.addSelectedPlans();
  assert.match(plans.data.message, /保存失败/);
  assert.equal(plans.data.selectedCount, 2);
  assert.equal(storage.has(taskKey), false);
  assert.deepEqual(storage.get(reviewKey), pending);

  voice.failStorageWrite(undefined);
  let writes = 0;
  const set = storage.set;
  storage.set = function (key, value) {
    if (key === taskKey) writes += 1;
    return set.call(this, key, value);
  };
  plans.addSelectedPlans();
  assert.equal(writes, 1);
  stale.addSelectedPlans();
  assert.equal(writes, 1);
  assert.equal(voice.repo.listTasks().length, 2);
  assert.equal(stale.data.hasPending, false);
  assert.equal(stale.data.suggestions[1].taskDate, '2027-03-02');
});

test('确认后生成可转发的普通微信卡片，撤回后恢复私密标记', async () => {
  const diary = createVoicePanel();
  const entry = diary.repo.saveEntry({ title: '饭后散步', content: '测试正文', isDraft: false });
  const link = { shareId: 'a'.repeat(32), token: 'b'.repeat(32) };
  let share = { active: false, revision: 0 };
  const requests = [];
  diary.setDiaryShareService(request => {
    requests.push(request);
    if (request.action === 'publishCard') {
      assert.deepEqual(request, { action: 'publishCard', entryId: entry.id, revision: 0,
        title: entry.title, content: entry.content, date: entry.entryDate });
      share = { active: true, revision: 1, audience: 'card', title: entry.title, ...link };
    } else if (request.action === 'read') {
      assert.deepEqual(request, { action: 'read', ...link });
      return share.active ? { ok: true, entry: { title: entry.title, content: entry.content, date: entry.entryDate }, canForward: true }
        : { ok: false, unavailable: true, message: '分享已撤回。' };
    } else if (request.action === 'revoke') {
      assert.equal(request.revision, 1);
      share = { active: false, revision: 2 };
    } else assert.equal(request.action, 'status');
    return { ok: true, share };
  });

  diary.openPage('profile');
  assert.equal(requests.length, 0);
  const page = diary.openPage('diary-share', { id: entry.id });
  await page.refreshShare();
  diary.setModalConfirm(false);
  await page.generateCard();
  assert.equal(requests.some(request => request.action === 'publishCard'), false);
  assert.equal(diary.repo.listEntries()[0].textShareState, undefined);
  assert.match(diary.modals.at(-1).content, /拿到卡片的人都能查看/);
  diary.setModalConfirm(true);
  await page.generateCard();
  const card = page.onShareAppMessage();
  assert.equal(card.title, entry.title);
  assert.match(card.path, /^\/pages\/shared-diary\/index\?/);
  assert.match(card.path, new RegExp(link.token));
  assert.ok(!JSON.stringify(card).includes(entry.content));
  assert.equal(diary.repo.listEntries()[0].textShareState, 'active');
  assert.equal(diary.repo.listEntries()[0].attachments.length, 0);
  const reader = diary.openPage('shared-diary', link);
  await reader.loadDiary();
  assert.equal(reader.data.canForward, true);
  assert.deepEqual(reader.onShareAppMessage(), card);

  await page.revokeShare();
  assert.equal(page.data.share.active, false);
  assert.equal(page.onShareAppMessage().path, '/pages/today/index');
  assert.equal(diary.repo.listEntries()[0].textShareState, undefined);
  assert.equal(diary.repo.listEntries()[0].content, entry.content);
  await reader.loadDiary();
  assert.equal(reader.data.entry, null);
  assert.equal(reader.data.canForward, false);
});

test('日记照片自动随卡片分批上传，丢失的上传响应可重试，原图可保留', async () => {
  const diary = createVoicePanel();
  const original = '/local/pic.jpg';
  const jpeg = '/9j/' + 'A'.repeat(136000);
  const files = new Map([[original, jpeg]]);
  const previews = diary.enableSharePhotoFiles(files);
  const entry = diary.repo.saveEntry({ title: '在路上', content: '路过公园。', isDraft: false,
    attachments: [{ id: 'photo-1', filePath: original, createdAt: 0 }] });
  const link = { shareId: 'c'.repeat(32), token: 'd'.repeat(32) };
  let share = { active: false, revision: 0 };
  const requests = [];
  const offsets = [];
  let uploaded = '';
  let uploadId;
  diary.setDiaryShareService(request => {
    requests.push(request.action);
    if (request.action === 'stageCardPhotos') {
      assert.ok(request.chunk.length <= 48000);
      offsets.push(request.offset);
      uploadId ??= request.photoUploadId;
      assert.equal(request.photoUploadId, uploadId);
      if (request.offset === uploaded.length) uploaded += request.chunk;
      if (offsets.length === 1) throw Object.assign(new Error('response lost'), { errCode: -1 });
      return { ok: true, nextOffset: uploaded.length };
    } else if (request.action === 'publishCard') {
      assert.equal(request.photos, undefined);
      assert.equal(request.photoUploadId, uploadId);
      assert.equal(request.photoUploadSize, jpeg.length);
      assert.equal(uploaded, jpeg);
      assert.ok(!JSON.stringify(request).includes(original));
      share = { active: true, audience: 'card', photoCount: 1, revision: 1, ...link };
    } else if (request.action === 'read') {
      return share.active ? { ok: true, entry: { title: entry.title, content: entry.content, date: entry.entryDate },
        canForward: true, photos: [jpeg] } : { ok: false, unavailable: true };
    } else if (request.action === 'revoke') {
      assert.deepEqual(request, { action: 'revoke', entryId: entry.id, revision: 1 });
      share = { active: false, revision: 2 };
    }
    return { ok: true, share };
  });
  const author = diary.openPage('diary-share', { id: entry.id });
  await author.refreshShare();
  assert.equal(author.data.attachments.length, 1);
  diary.setModalConfirm(false);
  await author.generateCard();
  assert.equal(requests.includes('stageCardPhotos'), false);
  assert.equal(requests.includes('publishCard'), false);
  assert.match(diary.modals.at(-1).content, /1 张照片/);
  diary.setModalConfirm(true);
  await author.generateCard();
  assert.deepEqual(offsets, [0, 0, 48000, 96000]);
  assert.equal(author.data.share.photoCount, 1);
  assert.equal(files.has(original + '.compressed'), false);
  const reader = diary.openPage('shared-diary', link);
  await reader.loadDiary();
  assert.equal(reader.data.photos.length, 1);
  const [preview] = reader.data.photos;
  assert.equal(files.get(preview), jpeg);
  reader.previewPhoto({ currentTarget: { dataset: { path: preview } } });
  assert.deepEqual(previews, [{ current: preview, urls: [preview] }]);
  const journal = diary.openPage('journal');
  assert.equal(journal.data.groups[0].entries[0].isShared, true);
  diary.setModalConfirm(false);
  const event = { currentTarget: { dataset: { id: entry.id } } };
  await journal.revokeShare(event);
  assert.equal(requests.includes('revoke'), false);
  diary.setModalConfirm(true);
  await journal.revokeShare(event);
  assert.equal(journal.data.groups[0].entries[0].isShared, false);
  await reader.loadDiary();
  assert.deepEqual(reader.data.photos, []);
  assert.equal(files.has(preview), false);
  assert.equal(files.get(original), jpeg);
});

test('编辑器分享按钮直接给微信返回同一张卡片，内容未就绪时等后台上传', async () => {
  const diary = createVoicePanel();
  const image = '/local/direct-photo.jpg';
  const jpeg = '/9j/' + 'A'.repeat(20);
  diary.enableSharePhotoFiles(new Map([[image, jpeg]]));
  const entry = diary.repo.saveEntry({ title: '已保存标题', content: '已保存正文', isDraft: false,
    attachments: [{ id: 'photo', filePath: image, createdAt: 0 }] });
  const link = { shareId: 'a'.repeat(32), token: 'd'.repeat(32) };
  const actions = [];
  let finish;
  const canPublish = new Promise(resolve => { finish = resolve; });
  let active = false;
  diary.setDiaryShareService(async request => {
    actions.push(request.action);
    if (request.action === 'prepareCard') return { ok: true, share: { active: false, revision: 0 }, link };
    if (request.action === 'read') return active ? { ok: true, entry: { title: entry.title, content: entry.content, date: entry.entryDate }, photos: [jpeg], canForward: true }
      : { ok: true, pending: true };
    assert.equal(request.cardToken, link.token);
    if (request.action === 'reserveCard') return { ok: true, share: { active: false, revision: 1 } };
    if (request.action === 'stageCardPhotos') {
      assert.equal(request.chunk, jpeg);
      return { ok: true, nextOffset: jpeg.length };
    }
    assert.equal(request.action, 'publishCard');
    assert.equal(request.content, entry.content);
    assert.equal(request.revision, 1);
    await canPublish;
    active = true;
    return { ok: true, share: { active: true, revision: 2, audience: 'card', title: entry.title, ...link } };
  });
  const journal = diary.openPage('journal');
  const editor = diary.openEditor(entry.id);
  journal.selectComponent = () => editor;
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(actions, ['prepareCard']);
  editor.onContent({ detail: { value: '未保存的修改' } });
  editor.onTitle({ detail: { value: '未保存的新标题' } });
  assert.equal(journal.onShareAppMessage({ from: 'menu' }).path, '/pages/today/index');
  const button = { from: 'button' };
  const card = journal.onShareAppMessage(button);
  assert.equal(card.title, entry.title);
  assert.equal(card.imageUrl, '/assets/diary-share-cover.jpg');
  assert.ok(!JSON.stringify(card).includes(entry.content));
  assert.ok(!JSON.stringify(card).includes(image));
  assert.equal(card.path, `/pages/shared-diary/index?shareId=${link.shareId}&token=${link.token}`);
  assert.deepEqual(journal.onShareAppMessage(button), card);
  assert.equal(diary.navigation.length, 0);
  const reader = diary.openPage('shared-diary', link);
  await reader.loadDiary();
  assert.equal(reader.data.pending, true);
  assert.equal(reader.data.entry, null);
  finish();
  await new Promise(resolve => setImmediate(resolve));
  await reader.loadDiary();
  assert.equal(reader.data.pending, false);
  assert.equal(reader.data.entry.content, entry.content);
  assert.deepEqual(reader.onShareAppMessage(button), card);
  diary.repo.saveEntry({ id: entry.id, title: '后来保存的新标题' });
  assert.deepEqual(journal.onShareAppMessage(button), card);
  assert.equal(diary.repo.listEntries()[0].textShareState, 'active');
  assert.equal(actions.filter(action => action === 'publishCard').length, 1);
  reader.onUnload();
});

test('旧版群卡片继续核验会话，权限失效后重新进入会清空正文', async () => {
  const diary = createVoicePanel();
  const entry = diary.repo.saveEntry({ title: '晚饭', content: '大家一起吃饭。', isDraft: false });
  const link = { shareId: 'a'.repeat(32), token: 'b'.repeat(32) };
  let available = true;
  diary.setDiaryShareService(request => {
    assert.deepEqual(request, { action: 'read', ...link, chatCloudId: 'wechat-room-proof' });
    return available ? { ok: true, entry: { title: entry.title, content: entry.content, date: entry.entryDate } }
      : { ok: false, message: '这篇分享不可用。' };
  });
  const reader = diary.openPage('../share-chat/card', link);
  await reader.readCard();
  assert.equal(reader.data.entry.content, entry.content);
  reader.onHide();
  assert.equal(reader.data.entry, null);
  available = false;
  await reader.readCard();
  assert.equal(reader.data.entry, null);
  assert.match(reader.data.error, /不可用/);
});

test('好友只读页重新打开时校验权限，撤回后清空旧正文', async () => {
  const diary = createVoicePanel();
  const link = { shareId: 'a'.repeat(32), token: 'b'.repeat(32) };
  let active = true;
  diary.setDiaryShareService(request => {
    assert.deepEqual(request, { action: 'read', ...link });
    return active ? { ok: true, entry: { title: '雨天', content: '这段文字仅好友可见。', date: '2026-12-07' } }
      : { ok: false, unavailable: true, message: '这篇分享不可用。' };
  });
  const page = diary.openPage('shared-diary', link);
  await page.loadDiary();
  assert.equal(page.data.entry.title, '雨天');
  assert.equal(diary.repo.listEntries().length, 0);
  page.onHide();
  assert.equal(page.data.entry, null);
  active = false;
  await page.loadDiary();
  assert.equal(page.data.entry, null);
  assert.equal(page.data.unavailable, true);
});

test('首次进入直接看本机记录，拒绝选图后仍能保存日记和计划', () => {
  const diary = createVoicePanel();
  const initialCloudActions = [...diary.cloudActions];
  diary.showApp();
  diary.openPage('today');
  assert.deepEqual(diary.cloudActions, initialCloudActions);
  const draft = diary.repo.saveEntry({ title: '继续手写' });
  const editor = diary.openEditor(draft.id);
  editor.chooseImages();
  editor.setData({ content: '回到正文写下来。' });
  editor.saveEntry();
  assert.equal(diary.repo.listEntries()[0].content, '回到正文写下来。');
  assert.equal(diary.repo.listEntries()[0].isDraft, false);
  const plans = diary.openPage('plans', { edit: 'new' });
  plans.onTitle({ detail: { value: '晚上买菜' } });
  plans.saveTask();
  assert.equal(diary.repo.listTasks()[0].title, '晚上买菜');
  assert.equal(diary.subscriptionRequests(), 0);
});

test('晚间复盘续写当天原草稿，明日计划跨年时预填正确日期', t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(2026, 11, 31, 20) });
  const diary = createVoicePanel();
  diary.repo.saveTask({ title: '交报告', taskDate: '2026-12-30', status: 'completed', completedAt: Date.now() });
  diary.repo.saveTask({ title: '今天还没做完的事', taskDate: '2026-12-31' });
  const today = diary.openPage('today');
  today.openEveningReview();
  assert.equal(diary.navigation.pop(), '/pages/evening-review/index');
  today.addTomorrowTask();
  assert.equal(diary.navigation.pop(), '/pages/plans/index?edit=tomorrow');

  const review = diary.openPage('evening-review');
  assert.equal(review.data.today, '2026-12-31');
  assert.equal(review.data.tomorrow, '2027-01-01');
  assert.equal(review.data.completedCount, 1);
  assert.equal(review.data.unfinishedCount, 1);
  review.addTomorrowTask();
  assert.equal(diary.navigation.pop(), '/pages/plans/index?edit=tomorrow');
  const plans = diary.openPage('plans', { edit: 'tomorrow' });
  assert.equal(plans.data.taskDate, '2027-01-01');
  plans.onTitle({ detail: { value: '明天读书' } });
  plans.saveTask();
  assert.equal(plans.data.filter, 'future');
  assert.equal(plans.data.tasks[0].title, '明天读书');
  review.onShow();
  assert.equal(review.data.tomorrowPlans[0].title, '明天读书');

  review.writeReview();
  assert.equal(diary.navigation.pop(), '/pages/editor/index?id=evening-review-2026-12-31');
  const draft = diary.repo.listEntries()[0];
  assert.equal(draft.visibility, 'private');
  assert.match(draft.content, /交报告/);
  diary.repo.saveEntry({ ...draft, content: '我自己写的复盘' });
  review.onShow();
  assert.equal(review.data.draftLabel, '继续写复盘');
  review.writeReview();
  assert.equal(diary.repo.listEntries().length, 1);
  assert.equal(diary.repo.listEntries()[0].content, '我自己写的复盘');
  diary.repo.removeEntry(draft.id);
  review.onShow();
  review.writeReview();
  assert.equal(diary.navigation.pop(), '/pages/recycle-bin/index');
});

test('晚间复盘预览今天新完成的计划，确认后只补一次并保留编辑过的原草稿', t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(2026, 11, 6, 19) });
  const storage = new Map();
  const diary = createVoicePanel(storage);
  const date = '2026-12-06';
  const already = diary.repo.saveTask({ title: '交报告', taskDate: date, status: 'completed', completedAt: Date.now() });
  const later = diary.repo.saveTask({ title: '取快递', taskDate: date });
  const overdue = diary.repo.saveTask({ title: '寄材料', taskDate: '2026-12-05' });
  diary.repo.saveTask({ title: '昨天完成了', taskDate: '2026-12-05', status: 'completed',
    completedAt: new Date(2026, 11, 5, 18).getTime() });
  diary.repo.saveTask({ title: '喝杯茶', taskDate: date });
  const page = diary.openPage('evening-review');
  assert.equal(page.data.canSupplement, false);
  page.writeReview();
  const draft = diary.repo.listEntries()[0];
  assert.deepEqual(draft.eveningCompletedPlans, [{ id: already.id, title: already.title }]);
  const editor = diary.openEditor(draft.id);
  const written = draft.content + '\n\n窗外下雨了。\n我把纸和笔放回原处。  \n';
  editor.setData({ title: '下雨的夜晚', content: written });
  editor.saveDraft();
  t.mock.timers.setTime(new Date(2026, 11, 6, 20).getTime());
  diary.repo.setTaskCompleted(later.id, true);
  diary.repo.setTaskCompleted(overdue.id, true);
  diary.repo.saveTask({ id: already.id, title: '已归档的报告' });
  page.onShow();
  assert.equal(page.data.canSupplement, true);

  page.previewCompletedPlans();
  const preview = page.data.supplementPreview;
  assert.deepEqual(preview.plans.map(plan => plan.id), [later.id, overdue.id]);
  assert.equal(diary.repo.listEntries()[0].content, written);
  page.closeSupplementPreview();
  page.confirmCompletedPlans();
  assert.equal(diary.repo.listEntries()[0].content, written);
  page.previewCompletedPlans();
  page.confirmCompletedPlans();
  page.confirmCompletedPlans();

  const reopened = createVoicePanel(storage);
  const [updated] = reopened.repo.listEntries();
  assert.equal(reopened.repo.listEntries().length, 1);
  assert.equal(updated.id, draft.id);
  assert.equal(updated.title, '下雨的夜晚');
  assert.equal(updated.visibility, 'private');
  assert.equal(updated.isDraft, true);
  assert.equal(updated.content, written + '\n补记完成的计划\n• 取快递\n• 寄材料');
  assert.deepEqual(updated.eveningCompletedPlans.map(plan => plan.id), [already.id, later.id, overdue.id]);
  const review = reopened.openPage('evening-review');
  review.previewCompletedPlans();
  assert.equal(review.data.supplementPreview, null);
  review.writeReview();
  assert.equal(reopened.navigation.pop(), `/pages/editor/index?id=${draft.id}`);
  assert.equal(reopened.openEditor(draft.id).data.content, updated.content);
});

test('旧复盘草稿识别已写条目，补入失败可重试，后写的内容照常保留', t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(2026, 11, 6, 20) });
  const diary = createVoicePanel();
  const date = '2026-12-06';
  const createCompleted = (title, hour) => diary.repo.saveTask({
    title, taskDate: date, status: 'completed', completedAt: new Date(2026, 11, 6, hour).getTime()
  });
  const later = createCompleted('看书', 19);
  const already = createCompleted('看书', 17);
  const manual = createCompleted('买菜', 17);
  const draft = diary.repo.saveEntry({
    id: 'evening-review-2026-12-06', entryDate: date, title: '旧复盘',
    content: '今天完成的事\n• 看书\n\n今天还没做完\n• 看书\n\n今晚想记下的事\n买菜'
  });
  const page = diary.openPage('evening-review');
  page.previewCompletedPlans();
  assert.deepEqual(page.data.supplementPreview.plans.map(plan => plan.id), [later.id]);

  const newestText = draft.content + '\n多留一行给明天。';
  diary.repo.saveEntry({ id: draft.id, content: newestText });
  diary.failStorageWrite('xiaochao.entries.v1');
  page.confirmCompletedPlans();
  assert.equal(diary.repo.listEntries()[0].content, newestText);
  assert.equal(page.data.supplementPreview.plans[0].id, later.id);
  diary.failStorageWrite(undefined);
  page.confirmCompletedPlans();
  assert.equal(diary.repo.listEntries()[0].content, newestText + '\n\n补记完成的计划\n• 看书');
  assert.deepEqual(diary.repo.listEntries()[0].eveningCompletedPlans.map(plan => plan.id), [already.id, manual.id, later.id]);
  page.previewCompletedPlans();
  assert.equal(page.data.supplementPreview, null);
});

test('晚间复盘补录只写预览中仍有效的计划，发布或跨天后不写入', t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(2026, 11, 6, 23) });
  const diary = createVoicePanel();
  const date = '2026-12-06';
  const draft = diary.repo.saveEntry({ id: `evening-review-${date}`, title: '我的复盘', content: '写好的正文', entryDate: date });
  const first = diary.repo.saveTask({ title: '第一个计划', taskDate: date });
  const second = diary.repo.saveTask({ title: '第二个计划', taskDate: date });
  const third = diary.repo.saveTask({ title: '第三个计划', taskDate: date });
  const page = diary.openPage('evening-review');
  diary.repo.setTaskCompleted(first.id, true);
  page.previewCompletedPlans();
  diary.repo.setTaskCompleted(second.id, true);
  page.confirmCompletedPlans();
  assert.match(diary.repo.listEntries()[0].content, /第一个计划/);
  assert.doesNotMatch(diary.repo.listEntries()[0].content, /第二个计划/);

  page.previewCompletedPlans();
  diary.repo.setTaskCompleted(second.id, false);
  diary.repo.setTaskCompleted(third.id, true);
  page.confirmCompletedPlans();
  assert.deepEqual(page.data.supplementPreview.plans.map(plan => plan.id), [third.id]);
  assert.doesNotMatch(diary.repo.listEntries()[0].content, /第三个计划/);
  const published = diary.repo.saveEntry({ id: draft.id, isDraft: false });
  page.confirmCompletedPlans();
  assert.deepEqual(diary.repo.listEntries()[0], published);
  assert.equal(page.data.canSupplement, false);

  const restored = diary.repo.saveEntry({ id: draft.id, isDraft: true });
  page.onShow();
  page.previewCompletedPlans();
  t.mock.timers.setTime(new Date(2026, 11, 7, 0, 1).getTime());
  page.confirmCompletedPlans();
  assert.deepEqual(diary.repo.listEntries()[0], restored);
  assert.equal(page.data.supplementPreview, null);
});

test('明日计划勾选并预览时间与重要程度，确认后写入原草稿且重开去重', t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(2026, 11, 31, 20) });
  const storage = new Map();
  const diary = createVoicePanel(storage);
  const date = '2026-12-31';
  const tomorrow = '2027-01-01';
  const draft = diary.repo.saveEntry({
    id: `evening-review-${date}`, title: '年末复盘', entryDate: date, content: '晚上写了一段话。  \n',
    eveningCompletedPlans: [{ id: 'today-plan', title: '今天的计划' }]
  });
  const important = diary.repo.saveTask({ title: '拿资料', taskDate: tomorrow,
    dueAt: new Date(2027, 0, 1, 8, 30).getTime(), priority: 'high' });
  const normal = diary.repo.saveTask({ title: '买菜', taskDate: tomorrow, dueAt: new Date(2027, 0, 1, 18).getTime() });
  const allDay = diary.repo.saveTask({ title: '整理照片', taskDate: tomorrow });
  diary.repo.saveTask({ title: '当天的待办', taskDate: date });
  diary.repo.saveTask({ title: '后天的待办', taskDate: '2027-01-02' });
  diary.repo.saveTask({ title: '明天已完成', taskDate: tomorrow, status: 'completed' });
  diary.repo.saveTask({ title: '明天已跳过', taskDate: tomorrow, status: 'skipped' });
  const plansBefore = diary.repo.listTasks();
  const page = diary.openPage('evening-review');
  page.openTomorrowSelection();
  const choose = (...plans) => page.chooseTomorrowPlans({ detail: { value: plans.map(plan => plan.id) } });
  assert.deepEqual(page.data.tomorrowSelection.options.map(plan => plan.id), [important.id, normal.id, allDay.id]);
  assert.equal(page.data.tomorrowSelection.selectedCount, 0);
  page.confirmTomorrowPlans();
  assert.deepEqual(diary.repo.listEntries()[0], draft);

  choose(normal, important);
  page.previewTomorrowPlans();
  assert.deepEqual(page.data.tomorrowSelection.preview.map(plan => [plan.id, plan.time, plan.priorityLabel]), [
    [important.id, '08:30', '重要'], [normal.id, '18:00', '普通']
  ]);
  page.returnToTomorrowSelection();
  assert.equal(page.data.tomorrowSelection.selectedCount, 2);
  choose(important, allDay);
  page.previewTomorrowPlans();
  assert.deepEqual(diary.repo.listEntries()[0], draft);
  page.confirmTomorrowPlans();
  page.confirmTomorrowPlans();
  const block = '\n明天要做的事\n• 拿资料 · 08:30 · 重要\n• 整理照片 · 全天 · 普通';
  const stored = diary.repo.listEntries()[0];
  assert.equal(stored.content, draft.content + block);
  assert.equal(stored.id, draft.id);
  assert.equal(stored.title, draft.title);
  assert.equal(stored.isDraft, true);
  assert.deepEqual(stored.eveningTomorrowPlanIds, [important.id, allDay.id]);
  assert.deepEqual(stored.eveningCompletedPlans, draft.eveningCompletedPlans);
  assert.deepEqual(diary.repo.listTasks(), plansBefore);

  const reopened = createVoicePanel(storage);
  reopened.repo.saveTask({ id: important.id, title: '修改后的计划名称' });
  const personal = '\n\n这段是后来写的个人文字。\n';
  reopened.repo.saveEntry({ id: draft.id, content: stored.content + personal });
  const review = reopened.openPage('evening-review');
  review.openTomorrowSelection();
  assert.deepEqual(review.data.tomorrowSelection.options.map(plan => plan.id), [normal.id]);
  review.chooseTomorrowPlans({ detail: { value: [normal.id] } });
  review.previewTomorrowPlans();
  review.confirmTomorrowPlans();
  assert.equal(reopened.repo.listEntries().length, 1);
  assert.equal(reopened.repo.listEntries()[0].content, stored.content + '\n• 买菜 · 18:00 · 普通' + personal);
  review.openTomorrowSelection();
  assert.equal(review.data.tomorrowSelection, null);
});

test('带入预览遇到时间或重要程度变动须再确认，写入失败和旧页面重试也不重复', t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(2026, 11, 6, 23) });
  const diary = createVoicePanel();
  const draft = diary.repo.saveEntry({
    id: 'evening-review-2026-12-06', content: '原正文\n\n明天要做的事\n• 读书', entryDate: '2026-12-06'
  });
  const completed = diary.repo.saveTask({ title: '读书', taskDate: '2026-12-06', status: 'completed', completedAt: Date.now() });
  const task = diary.repo.saveTask({ title: '寄资料', taskDate: '2026-12-07', timePeriod: '晚上' });
  const page = diary.openPage('evening-review');
  const stale = diary.openPage('evening-review');
  const preview = instance => {
    instance.openTomorrowSelection();
    instance.chooseTomorrowPlans({ detail: { value: [task.id] } });
    instance.previewTomorrowPlans();
  };
  page.previewCompletedPlans();
  assert.equal(page.data.supplementPreview.plans[0].id, completed.id);
  preview(page);
  assert.equal(page.data.supplementPreview, null);
  assert.equal(page.data.tomorrowSelection.preview[0].time, '晚上');
  diary.repo.saveTask({ id: task.id, priority: 'high', dueAt: new Date(2026, 11, 7, 19, 30).getTime() });
  page.confirmTomorrowPlans();
  assert.deepEqual(diary.repo.listEntries()[0], draft);
  assert.equal(page.data.tomorrowSelection.preview, null);
  assert.equal(page.data.tomorrowSelection.selectedCount, 1);
  page.previewTomorrowPlans();
  preview(stale);
  assert.equal(page.data.tomorrowSelection.preview[0].priorityLabel, '重要');
  assert.equal(page.data.tomorrowSelection.preview[0].time, '19:30');

  diary.failStorageWrite('xiaochao.entries.v1');
  page.confirmTomorrowPlans();
  assert.deepEqual(diary.repo.listEntries()[0], draft);
  diary.failStorageWrite(undefined);
  page.confirmTomorrowPlans();
  const updated = diary.repo.listEntries()[0];
  assert.equal(updated.content, draft.content + '\n• 寄资料 · 19:30 · 重要');
  stale.confirmTomorrowPlans();
  assert.equal(stale.data.tomorrowSelection, null);
  assert.deepEqual(diary.repo.listEntries()[0], updated);
});

test('晚间复盘默认关闭，每天到点提醒，改期前确认已删除旧系列', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(2026, 11, 31, 22) });
  const storage = new Map();
  const diary = createVoicePanel(storage);
  const page = diary.openPage('evening-review');
  assert.equal(page.data.reminderTime, '21:00');
  assert.equal(page.data.calendarStatus, 'off');
  assert.equal(diary.repeatCalendarRequests.length, 0);
  page.changeTime({ detail: { value: '20:30' } });
  const adding = page.addReminder();
  await page.addReminder();
  assert.equal(diary.repeatCalendarRequests.length, 1);
  const request = diary.repeatCalendarRequests[0];
  assert.equal(request.startTime, new Date(2027, 0, 1, 20, 30).getTime() / 1000);
  assert.equal(request.repeatInterval, 'day');
  assert.equal(request.alarmOffset, 0);
  request.success();
  await adding;
  assert.equal(page.data.calendarStatus, 'added');
  assert.equal(diary.repo.listTasks().length, 0);

  const reopened = createVoicePanel(storage);
  const next = reopened.openPage('evening-review');
  assert.equal(next.data.reminderTime, '20:30');
  next.changeTime({ detail: { value: '23:15' } });
  assert.equal(next.data.calendarTime, '20:30');
  await next.addReminder();
  reopened.setModalConfirm(false);
  next.manageReminder();
  assert.equal(next.data.calendarStatus, 'added');
  reopened.setModalConfirm(true);
  next.manageReminder();
  assert.equal(next.data.calendarStatus, 'off');
  const readding = next.addReminder();
  assert.equal(reopened.repeatCalendarRequests[0].startTime, new Date(2026, 11, 31, 23, 15).getTime() / 1000);
  reopened.repeatCalendarRequests[0].success();
  await readding;
  assert.equal(next.data.calendarTime, '23:15');
});

test('晚间复盘只移动今天未完成的单次计划，跨年保留原计划和时间', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(2026, 11, 31, 20) });
  const diary = createVoicePanel();
  const today = '2026-12-31';
  const task = diary.repo.saveTask({
    title: '交报告', taskDate: today, dueAt: new Date(2026, 11, 31, 18, 15).getTime(), priority: 'high'
  });
  const period = diary.repo.saveTask({ title: '取快递', taskDate: today, timePeriod: '晚上' });
  const excluded = [
    diary.repo.saveTask({ title: '每天读书', taskDate: today, repeatRule: 'daily' }),
    diary.repo.saveTask({ title: '每周聚餐', taskDate: today, repeatRule: 'weekly' }),
    diary.repo.saveTask({ title: '已完成', taskDate: today, status: 'completed' }),
    diary.repo.saveTask({ title: '已跳过', taskDate: today, status: 'skipped' }),
    diary.repo.saveTask({ title: '昨天的待办', taskDate: '2026-12-30' }),
    diary.repo.saveTask({ title: '已删除', taskDate: today, deletedAt: Date.now() })
  ];
  const review = diary.openPage('evening-review');
  assert.deepEqual(review.data.movablePlans.map(plan => plan.id), [task.id, period.id]);
  const move = plan => review.movePlanToTomorrow({ currentTarget: { dataset: { id: plan.id } } });
  await Promise.all([move(task), move(task)]);
  await move(task);
  await move(period);
  for (const plan of excluded) await move(plan);
  const tasks = diary.repo.listTasks(true);
  assert.equal(tasks.length, 2 + excluded.length);
  const moved = tasks.find(plan => plan.id === task.id);
  assert.equal(moved.clientRequestId, task.clientRequestId);
  assert.equal(moved.version, task.version + 1);
  assert.equal(moved.taskDate, '2027-01-01');
  assert.equal(moved.dueAt, new Date(2027, 0, 1, 18, 15).getTime());
  assert.equal(moved.priority, 'high');
  const movedPeriod = tasks.find(plan => plan.id === period.id);
  assert.equal(movedPeriod.taskDate, '2027-01-01');
  assert.equal(movedPeriod.dueAt, null);
  assert.deepEqual(review.data.movablePlans, []);
  assert.deepEqual(review.data.tomorrowPlans.map(plan => [plan.id, plan.time]), [[task.id, '18:15'], [period.id, '晚上']]);
  for (const plan of excluded) assert.equal(tasks.find(item => item.id === plan.id).taskDate, plan.taskDate);
});

test('晚间复盘改期重试沿用同一微信授权，并提示处理手机日历原事件', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(2026, 11, 6, 19) });
  const diary = createVoicePanel();
  const dueAt = new Date(2026, 11, 6, 20).getTime();
  const original = { token: 'original-grant', dueAt, status: 'queued' };
  const task = diary.repo.saveTask({
    title: '准备材料', taskDate: '2026-12-06', dueAt, priority: 'high', wechatReminder: original
  });
  const newDueAt = new Date(2026, 11, 7, 20).getTime();
  let current = original;
  let moves = 0;
  diary.setReminderService(request => {
    if (request.action === 'statuses') return { ok: true, reminders: [{ ...current, taskId: task.id }] };
    assert.equal(request.action, 'reschedule');
    assert.equal(request.taskId, task.id);
    assert.equal(request.previousToken, original.token);
    assert.equal(request.dueAt, newDueAt);
    if (++moves === 1) {
      current = { token: request.token, dueAt: request.dueAt, status: 'queued' };
      throw new Error('响应中断');
    }
    assert.equal(request.token, current.token);
    return { ok: true, reminder: current };
  });
  const plans = diary.openPage('plans');
  const tap = { currentTarget: { dataset: { id: task.id } } };
  const adding = plans.addCalendar(tap);
  diary.calendarRequests[0].success();
  await adding;

  const review = diary.openPage('evening-review');
  await Promise.all([review.movePlanToTomorrow(tap), review.movePlanToTomorrow(tap)]);
  assert.equal(moves, 1);
  assert.equal(review.data.movablePlans[0].id, task.id);
  assert.equal(diary.repo.listTasks()[0].taskDate, '2026-12-06');
  assert.equal(diary.modals.at(-1).title, '暂时无法移到明天');

  await review.movePlanToTomorrow(tap);
  assert.equal(moves, 2);
  assert.equal(diary.subscriptionRequests(), 0);
  assert.equal(diary.calendarRequests.length, 1);
  assert.equal(diary.repo.listTasks().length, 1);
  assert.deepEqual(diary.repo.listTasks()[0].wechatReminder, current);
  assert.equal(review.data.tomorrowPlans[0].id, task.id);
  assert.equal(diary.modals.at(-1).title, '已移到明天');
  assert.match(diary.modals.at(-1).content, /手机日历更新原事件 .*2026-12-06 20:00/);
  assert.match(diary.modals.at(-1).content, /微信提醒已更新到新时间/);
});

test('从微信提醒打开对应计划，点完成后再次打开只显示已完成', async () => {
  const diary = createVoicePanel();
  diary.repo.saveTask({ id: 'record-other', title: '另一项计划' });
  const task = diary.repo.saveTask({ id: 'record-target', title: '准备明天的材料', taskDate: '2026-12-06', dueAt: new Date(2026, 11, 6, 16, 10).getTime() });
  const page = diary.openPage('plans', { reminderTask: task.id });
  assert.equal(page.data.editing, false);
  assert.deepEqual(page.data.reminderPlan, {
    title: task.title, dateLabel: '2026-12-06 16:10', statusLabel: '待完成', canComplete: true
  });
  await Promise.all([page.completeReminderPlan(), page.completeReminderPlan()]);
  assert.equal(page.data.reminderPlan.statusLabel, '已完成');
  assert.equal(page.data.reminderPlan.canComplete, false);
  assert.equal(diary.repo.listTasks().find(item => item.id === task.id).version, task.version + 1);
  const reopened = diary.openPage('plans', { reminderTask: task.id });
  assert.equal(reopened.data.filter, 'completed');
  assert.equal(reopened.data.reminderPlan.statusLabel, '已完成');
  reopened.closeReminderPlan();
  assert.equal(reopened.data.reminderPlan, null);
});

test('提醒指向已删除或本机缺少的计划时，停留在列表并给出对应提示', () => {
  const diary = createVoicePanel();
  const task = diary.repo.saveTask({ id: 'record-removed', title: '已移到回收站的计划' });
  diary.repo.removeTask(task.id);
  const deleted = diary.openPage('plans', { reminderTask: task.id });
  assert.equal(deleted.data.reminderPlan, null);
  assert.equal(deleted.data.reminderTaskId, '');
  assert.equal(diary.toasts.at(-1).title, '这项计划已删除');
  const absent = diary.openPage('plans', { reminderTask: 'record-absent' });
  assert.equal(absent.data.reminderPlan, null);
  assert.equal(diary.toasts.at(-1).title, '本机找不到这项计划');
});

function planForReschedule(diary) {
  const tomorrow = new Date();
  tomorrow.setDate(tomorrow.getDate() + 1);
  const pad = value => String(value).padStart(2, '0');
  const taskDate = `${tomorrow.getFullYear()}-${pad(tomorrow.getMonth() + 1)}-${pad(tomorrow.getDate())}`;
  const dueAt = new Date(`${taskDate}T15:00`).getTime();
  const task = diary.repo.saveTask({ title: '准备材料', taskDate, dueAt, priority: 'high',
    wechatReminder: { token: 'old-grant', dueAt, status: 'queued' } });
  return { task, newTime: '15:30', newDueAt: new Date(`${taskDate}T15:30`).getTime() };
}

function openPlanReminders(page, taskId) {
  page.openReminderSettings({ currentTarget: { dataset: { id: taskId } } });
  return page.data.reminderSettings;
}

function todayGroup(page, id) {
  return page.data.planGroups.find(group => group.id === id).tasks;
}

test('计划改期的云端响应丢失，重开后沿用同一次改期和授权', async () => {
  const storage = new Map();
  const diary = createVoicePanel(storage);
  const { task, newTime, newDueAt } = planForReschedule(diary);
  let remote = task.wechatReminder;
  diary.setReminderService(request => {
    if (request.action === 'statuses') return { ok: true, reminders: [{ ...remote, taskId: task.id }] };
    assert.equal(request.action, 'reschedule');
    assert.equal(request.previousToken, remote.token);
    assert.equal(request.note, undefined);
    remote = { token: request.token, dueAt: request.dueAt, status: 'queued' };
    throw new Error('改期成功后的响应丢失');
  });
  const page = diary.openPage('plans', { edit: task.id });
  page.setData({ time: newTime });
  page.onNote({ detail: { value: '用家里的打印机' } });
  await page.saveTask();
  const waiting = diary.repo.listTasks()[0];
  assert.equal(waiting.dueAt, task.dueAt);
  assert.equal(waiting.note, task.note);
  assert.equal(waiting.wechatReminder.pendingEdit.token, remote.token);

  const reopened = createVoicePanel(storage);
  reopened.setReminderService(request => {
    if (request.action === 'statuses') return { ok: true, reminders: [{ ...remote, taskId: task.id }] };
    assert.equal(request.action, 'reschedule');
    assert.equal(request.token, remote.token);
    assert.equal(request.note, undefined);
    return { ok: true, reminder: remote };
  });
  const retryPage = reopened.openPage('plans', { edit: task.id });
  assert.equal(retryPage.data.time, newTime);
  assert.equal(retryPage.data.note, '用家里的打印机');
  await retryPage.saveTask();
  assert.equal(reopened.repo.listTasks()[0].dueAt, newDueAt);
  assert.equal(reopened.repo.listTasks()[0].note, '用家里的打印机');
  assert.deepEqual(reopened.repo.listTasks()[0].wechatReminder, remote);
  assert.equal(diary.subscriptionRequests() + reopened.subscriptionRequests(), 0);
});

test('计划搜索匹配标题与备注，默认跨状态，沿用原筛选和计划日期', t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(2026, 11, 6, 12) });
  const diary = createVoicePanel();
  const timed = diary.repo.saveTask({ title: '准备会议材料', taskDate: '2026-12-06',
    dueAt: new Date(2026, 11, 6, 18, 15).getTime(), repeatRule: 'daily' });
  const future = diary.repo.saveTask({ title: '请教同事', note: '会议 Agenda', taskDate: '2026-12-07' });
  const overdue = diary.repo.saveTask({ title: '整理上次会议', taskDate: '2026-12-04', repeatRule: 'weekly' });
  const completed = diary.repo.saveTask({ title: '存档会议笔记', taskDate: '2026-12-03', status: 'completed', completedAt: Date.now() });
  const skipped = diary.repo.saveTask({ title: '整理照片', note: '会议截图', taskDate: '2026-12-05', status: 'skipped' });
  diary.repo.saveTask({ title: '已删除的会议', deletedAt: Date.now() });
  diary.repo.saveTask({ title: '买菜', taskDate: '2026-12-06' });
  const page = diary.openPage('plans');
  const filter = value => page.setFilter({ currentTarget: { dataset: { value } } });
  const search = value => page.onSearch({ detail: { value } });
  const resultIds = () => page.data.tasks.map(task => task.id);
  filter('skipped');
  search(' 会议 ');
  assert.equal(page.data.filters[0].value, 'all');
  assert.equal(page.data.filters[0].active, true);
  assert.deepEqual(resultIds(), [completed.id, overdue.id, skipped.id, timed.id, future.id]);
  assert.deepEqual(page.data.tasks.map(task => [task.dateLabel, task.statusLabel, task.repeatLabel]), [
    ['2026-12-03', '已完成', '单次'], ['2026-12-04', '已逾期', '每周'],
    ['2026-12-05', '已跳过', '单次'], ['2026-12-06 18:15', '待完成', '每天'], ['2026-12-07', '待完成', '单次']
  ]);
  for (const [value, expected] of [
    ['today', [overdue.id, timed.id]], ['future', [future.id]], ['overdue', [overdue.id]],
    ['completed', [completed.id]], ['skipped', [skipped.id]]
  ]) {
    filter(value);
    assert.deepEqual(resultIds(), expected);
  }
  search('AGENDA');
  assert.equal(page.data.hasTasks, false);
  filter('all');
  assert.deepEqual(resultIds(), [future.id]);
  page.clearSearch();
  assert.equal(page.data.searching, false);
  assert.equal(page.data.filter, 'skipped');
  assert.deepEqual(resultIds(), [skipped.id]);
  search('Agenda');
  assert.equal(page.data.searchFilter, 'all');
  assert.deepEqual(resultIds(), [future.id]);
});

test('从搜索结果可以编辑备注、查看提醒和恢复同一条待办', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(2026, 11, 6, 12) });
  const diary = createVoicePanel();
  const page = diary.openPage('plans', { edit: 'new' });
  page.onTitle({ detail: { value: '准备材料' } });
  page.onNote({ detail: { value: '找会议 Agenda' } });
  await page.saveTask();
  const plan = diary.repo.listTasks()[0];
  const archived = diary.repo.saveTask({ title: '找原表', note: '会议截图', taskDate: '2026-12-05', status: 'skipped' });
  const event = task => ({ currentTarget: { dataset: { id: task.id } } });

  page.onSearch({ detail: { value: '会议' } });
  assert.equal(page.data.tasks.length, 2);
  page.editTask(event(plan));
  assert.equal(page.data.note, '找会议 Agenda');
  page.onNote({ detail: { value: '找原始表格' } });
  await page.saveTask();
  assert.deepEqual(page.data.tasks.map(task => task.id), [archived.id]);
  assert.equal(diary.repo.listTasks().find(task => task.id === plan.id).note, '找原始表格');
  assert.equal(openPlanReminders(page, archived.id).taskId, archived.id);
  page.closeReminderSettings();
  assert.equal(page.data.tasks[0].canRestore, true);
  page.openRestorePlan(event(archived));
  await page.confirmRestorePlan();
  assert.equal(page.data.query, '会议');
  assert.equal(page.data.tasks[0].statusLabel, '待完成');
  assert.equal(page.data.tasks[0].canRestore, false);
  assert.equal(page.data.tasks[0].id, archived.id);
  assert.equal(diary.repo.listTasks().length, 2);
});

test('云端已经发出旧提醒时先保存新时间，点卡片才重新授权', async () => {
  const diary = createVoicePanel();
  const { task, newTime, newDueAt } = planForReschedule(diary);
  diary.setReminderService(request => {
    if (request.action === 'statuses') return { ok: true, reminders: [] };
    if (request.action === 'reschedule') return { ok: true, reminder: { ...task.wechatReminder, status: 'sent' } };
    assert.equal(request.action, 'schedule');
    assert.equal(request.previousToken, task.wechatReminder.token);
    return { ok: true, reminder: { token: request.token, dueAt: request.dueAt, status: 'queued' } };
  });
  const page = diary.openPage('plans', { edit: task.id });
  page.setData({ time: newTime });
  await page.saveTask();
  assert.equal(diary.repo.listTasks()[0].dueAt, newDueAt);
  assert.equal(openPlanReminders(page, task.id).wechat.setLabel, '微信到点提醒');
  assert.equal(diary.subscriptionRequests(), 0);
  await page.enableWechatReminder({ currentTarget: { dataset: { id: task.id } } });
  assert.equal(diary.subscriptionRequests(), 1);
  assert.equal(diary.repo.listTasks()[0].wechatReminder.dueAt, newDueAt);
});

test('拒绝授权和总开关关闭各有提示，打开设置后仍需用户点重新授权', async () => {
  const diary = createVoicePanel();
  const { task } = planForReschedule(diary);
  diary.repo.saveTask({ ...task, wechatReminder: undefined });
  let schedules = 0;
  diary.setReminderService(request => {
    if (request.action === 'statuses') return { ok: true, reminders: [] };
    assert.equal(request.action, 'schedule');
    schedules++;
    return { ok: true, reminder: { token: request.token, dueAt: request.dueAt, status: 'queued' } };
  });
  const page = diary.openPage('plans');
  page.setFilter({ currentTarget: { dataset: { value: 'future' } } });
  const tap = { currentTarget: { dataset: { id: task.id } } };
  page.openReminderSettings(tap);
  diary.setSubscriptionResult('reject');
  await page.enableWechatReminder(tap);
  assert.equal(page.data.reminderSettings.wechat.label, '微信提醒未授权');
  assert.equal(page.data.reminderSettings.wechat.setLabel, '重新授权');
  diary.setSubscriptionResult('disabled');
  await page.enableWechatReminder(tap);
  assert.equal(page.data.reminderSettings.wechat.label, '微信订阅开关已关闭');
  assert.equal(page.data.reminderSettings.wechat.openSettings, true);
  assert.equal(schedules, 0);
  diary.setSubscriptionResult('accept');
  page.openWechatAuthorization();
  assert.equal(diary.authorizationSettingsOpened(), 1);
  assert.equal(diary.subscriptionRequests(), 2);
  assert.equal(schedules, 0);
  await page.enableWechatReminder(tap);
  assert.equal(schedules, 1);
  assert.equal(page.data.reminderSettings.wechat.label, '微信到点提醒已设置');
  assert.equal(diary.repo.listTasks()[0].wechatReminderConsentIssue, undefined);
});

test('已失效的过期提醒可改期重设，待确认的提醒仅提示查收', async () => {
  const diary = createVoicePanel();
  const { task, newTime, newDueAt } = planForReschedule(diary);
  const dueAt = Date.now() - 60000;
  const day = new Date(dueAt);
  const component = value => String(value).padStart(2, '0');
  const taskDate = `${day.getFullYear()}-${component(day.getMonth() + 1)}-${component(day.getDate())}`;
  diary.repo.saveTask({ id: task.id, dueAt, taskDate, wechatReminder: {
    token: 'old-grant', dueAt, status: 'failed', failureReason: 'authorization'
  } });
  diary.setReminderService(request => {
    assert.equal(request.action, 'statuses');
    return { ok: true, reminders: [] };
  });
  const page = diary.openPage('plans');
  const tap = { currentTarget: { dataset: { id: task.id } } };
  page.openReminderSettings(tap);
  assert.equal(page.data.reminderSettings.wechat.label, '微信提醒授权已失效');
  assert.equal(page.data.reminderSettings.wechat.editLabel, '改期重设');
  assert.equal(page.data.reminderSettings.wechat.setLabel, undefined);
  page.editTask(tap);
  page.setData({ taskDate: task.taskDate, time: newTime });
  await page.saveTask();
  assert.equal(diary.repo.listTasks()[0].dueAt, newDueAt);
  assert.equal(page.data.reminderSettings.wechat.setLabel, '重新授权');
  diary.repo.setWechatReminder(task.id, { token: 'old-grant', dueAt, status: 'unknown' });
  page.refresh();
  assert.match(page.data.reminderSettings.wechat.help, /服务通知/);
  assert.equal(page.data.reminderSettings.wechat.setLabel, undefined);
  assert.equal(page.data.reminderSettings.wechat.editLabel, undefined);
  await page.enableWechatReminder(tap);
  assert.equal(diary.subscriptionRequests(), 0);
});

test('提醒面板独立管理两种提醒，卡片显示两种实际设置的时间', async () => {
  const diary = createVoicePanel();
  const { task } = planForReschedule(diary);
  diary.repo.saveTask({ ...task, wechatReminder: undefined });
  let remote;
  diary.setReminderService(request => {
    if (request.action === 'statuses') return { ok: true, reminders: remote ? [{ ...remote, taskId: task.id }] : [] };
    assert.ok(['schedule', 'cancel'].includes(request.action));
    remote = { token: request.token, dueAt: request.dueAt, status: request.action === 'schedule' ? 'queued' : 'cancelled' };
    return { ok: true, reminder: remote };
  });
  const page = diary.openPage('plans');
  page.setFilter({ currentTarget: { dataset: { value: 'future' } } });
  const event = { currentTarget: { dataset: { id: task.id } } };
  page.openReminderSettings(event);
  assert.equal(page.data.reminderSettings.taskId, task.id);
  assert.equal(page.data.reminderSettings.calendar.status, 'available');
  assert.equal(page.data.reminderSettings.wechat.setLabel, '微信到点提醒');

  const adding = page.addCalendar(event);
  diary.calendarRequests[0].success();
  await adding;
  assert.equal(page.data.tasks[0].reminderSummary, '日历提前 15 分钟');
  await page.enableWechatReminder(event);
  assert.equal(page.data.tasks[0].reminderSummary, '日历提前 15 分钟 · 微信到点');
  assert.equal(page.data.reminderSettings.calendar.status, 'added');
  page.checkCalendar(event);
  assert.equal(page.data.tasks[0].reminderSummary, '微信到点');
  assert.equal(page.data.reminderSettings.calendar.status, 'available');
  assert.equal(page.data.reminderSettings.wechat.label, '微信到点提醒已设置');

  const readding = page.addCalendar(event);
  diary.calendarRequests[1].success();
  await readding;
  await page.clearWechatReminder(event);
  assert.equal(page.data.tasks[0].reminderSummary, '日历提前 15 分钟');
  assert.equal(page.data.reminderSettings.calendar.status, 'added');
  page.closeReminderSettings();
  assert.equal(page.data.reminderSettings, null);
});

test('手写和语音的单次计划都能手动添加到日历，每条只添加一次', async () => {
  const storage = new Map([[reviewKey, { id: 'voice-calendar', text: '后天上午十点取快递。明天上午去医院。' }]]);
  const voice = createVoicePanel(storage);
  voice.openPlans().addSelectedPlans();
  const page = voice.openPage('plans', { edit: 'new' });
  const tomorrow = voice.extractVoicePlans('明天上午九点交报告。')[0].taskDate;
  page.onTitle({ detail: { value: '交报告' } });
  page.onDate({ detail: { value: tomorrow } });
  page.onTime({ detail: { value: '09:00' } });
  page.saveTask();
  assert.equal(page.data.filter, 'future');
  assert.equal(voice.calendarRequests.length, 0);
  const dated = page.data.tasks.filter(task => openPlanReminders(page, task.id).calendar.status === 'available');
  assert.deepEqual(dated.map(task => task.title).sort(), ['交报告', '取快递']);

  for (const task of dated) {
    const event = { currentTarget: { dataset: { id: task.id } } };
    const count = voice.calendarRequests.length;
    const saving = page.addCalendar(event);
    await page.addCalendar(event);
    assert.equal(voice.calendarRequests.length, count + 1);
    const request = voice.calendarRequests.at(-1);
    assert.equal(request.title, task.title);
    assert.equal(request.startTime, task.dueAt / 1000);
    assert.equal(request.alarm, true);
    assert.equal(request.alarmOffset, 900);
    request.success();
    await saving;
    assert.equal(openPlanReminders(page, task.id).calendar.status, 'added');
    await page.addCalendar(event);
    assert.equal(voice.calendarRequests.length, count + 1);
  }
  assert.equal(voice.repo.backupRecords().tasks.some(task => 'reminderSummary' in task), false);
  const reopened = createVoicePanel(storage).openPage('plans');
  reopened.setFilter({ currentTarget: { dataset: { value: 'future' } } });
  assert.equal(reopened.data.tasks.filter(task => openPlanReminders(reopened, task.id).calendar.status === 'added').length, 2);
});

test('改期、完成和删除已导入的计划时提示处理手机日历里的原事件', async () => {
  const voice = createVoicePanel();
  const taskDate = voice.extractVoicePlans('明天下午三点交报告。')[0].taskDate;
  const task = voice.repo.saveTask({ title: '交报告', taskDate, dueAt: new Date(`${taskDate}T15:00:00`).getTime() });
  const page = voice.openPage('plans');
  const event = { currentTarget: { dataset: { id: task.id } } };
  const adding = page.addCalendar(event);
  voice.calendarRequests[0].success();
  await adding;

  page.editTask(event);
  page.onTitle({ detail: { value: '交修订版报告' } });
  page.onDate({ detail: { value: '2099-12-31' } });
  page.onTime({ detail: { value: '14:00' } });
  page.saveTask();
  assert.match(voice.modals.at(-1).content, /更新原事件 「交报告」/);
  assert.equal(voice.repo.listTasks()[0].title, '交修订版报告');
  await page.addCalendar(event);
  assert.equal(voice.calendarRequests.length, 1);

  page.toggleTask(event);
  assert.equal(voice.modals.at(-1).title, '计划已完成');
  assert.match(voice.modals.at(-1).content, /关闭提醒或删除原事件 「交报告」/);
  page.toggleTask(event);
  voice.openPage('today').toggleTask(event);
  assert.match(voice.modals.at(-1).content, /关闭提醒或删除原事件 「交报告」/);
  page.removeTask(event);
  assert.match(voice.modals.at(-1).content, /删除原事件 「交报告」/);
  assert.equal(voice.repo.listTasks().length, 0);
});

test('日历授权失败可重试，按月重复与未定具体时间的计划不会调用系统接口', async () => {
  const storage = new Map();
  const voice = createVoicePanel(storage);
  const dueAt = new Date(2099, 1, 3, 14).getTime();
  const taskDate = '2099-02-03';
  const eventFor = task => ({ currentTarget: { dataset: { id: task.id } } });
  const manual = voice.repo.saveTask({ title: '交报告', dueAt, taskDate });
  const recurring = voice.repo.saveTask({ title: '每月开会', dueAt, taskDate, repeatRule: 'monthly' });
  const timePeriod = voice.repo.saveTask({ title: '去医院', taskDate, timePeriod: '上午' });
  const page = voice.openPage('plans');
  for (const plan of [recurring, timePeriod]) await page.addCalendar(eventFor(plan));
  assert.equal(voice.calendarRequests.length, 0);
  assert.equal(voice.repeatCalendarRequests.length, 0);

  const first = page.addCalendar(eventFor(manual));
  voice.calendarRequests[0].fail({ errMsg: 'addPhoneCalendar:fail auth deny' });
  await first;
  assert.match(voice.modals.at(-1).content, /日历权限/);
  const key = `xiaochao.phone-calendar.v1.${manual.id}`;
  assert.equal(storage.has(key), false);

  const second = page.addCalendar(eventFor(manual));
  assert.equal(storage.get(key).status, 'pending');
  voice.failStorageWrite(key);
  voice.calendarRequests[1].success();
  await second;
  assert.equal(storage.get(key).status, 'pending');
  const reopened = createVoicePanel(storage);
  const recovered = reopened.openPage('plans');
  await recovered.addCalendar(eventFor(manual));
  assert.equal(reopened.calendarRequests.length, 0);
  recovered.checkCalendar(eventFor(manual));
  assert.equal(storage.get(key).status, 'added');
});

test('临近开始时到点提醒，确认原日程已删除后可按计划的新时间重新添加', async () => {
  const storage = new Map();
  const voice = createVoicePanel(storage);
  const startsSoon = new Date(Date.now() + 2 * 60 * 1000);
  startsSoon.setSeconds(0, 0);
  const taskDate = [
    startsSoon.getFullYear(), startsSoon.getMonth() + 1, startsSoon.getDate()
  ].map(value => String(value).padStart(2, '0')).join('-');
  const task = voice.repo.saveTask({ title: '日历测试', taskDate, dueAt: startsSoon.getTime() });
  const event = { currentTarget: { dataset: { id: task.id } } };
  const page = voice.openPage('plans');
  const first = page.addCalendar(event);
  assert.equal(voice.calendarRequests[0].alarmOffset, 0);
  voice.calendarRequests[0].success();
  await first;
  const key = `xiaochao.phone-calendar.v1.${task.id}`;
  assert.equal(storage.get(key).alarmOffset, 0);
  assert.equal(openPlanReminders(page, task.id).calendar.help, '到点提醒');

  // Existing reminders from the previous release have no stored offset.
  const { alarmOffset, ...oldEntry } = storage.get(key);
  storage.set(key, oldEntry);
  const reopened = createVoicePanel(storage);
  const plans = reopened.openPage('plans', { edit: task.id });
  const changedDate = reopened.extractVoicePlans('明天上午九点取快递。')[0].taskDate;
  plans.onDate({ detail: { value: changedDate } });
  plans.onTime({ detail: { value: '09:00' } });
  plans.saveTask();
  assert.equal(openPlanReminders(plans, task.id).calendar.label, '原日历事件待处理');
  assert.equal(plans.data.tasks[0].reminderSummary, '日历原事件待处理');
  await plans.addCalendar(event);
  assert.equal(reopened.calendarRequests.length, 0);

  reopened.setModalConfirm(false);
  plans.checkCalendar(event);
  assert.equal(plans.data.reminderSettings.calendar.status, 'added');
  assert.equal(storage.get(key).dueAt, startsSoon.getTime());
  reopened.setModalConfirm(true);
  plans.checkCalendar(event);
  assert.match(reopened.modals.at(-1).content, /请先在手机日历删除原日程/);
  assert.equal(storage.has(key), false);
  assert.equal(plans.data.reminderSettings.calendar.status, 'available');
  assert.equal(reopened.calendarRequests.length, 0);

  const next = plans.addCalendar(event);
  assert.equal(reopened.calendarRequests[0].alarmOffset, 900);
  assert.equal(reopened.calendarRequests[0].startTime, new Date(`${changedDate}T09:00:00`).getTime() / 1000);
  reopened.calendarRequests[0].success();
  await next;
  assert.equal(plans.data.reminderSettings.calendar.status, 'added');
});

test('每天计划只创建一组日历提醒，从今日完成时保留下一次的时间和系列', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(2026, 11, 6, 11) });
  const voice = createVoicePanel();
  const dueAt = new Date(2026, 11, 6, 22).getTime();
  const task = voice.repo.saveTask({ title: '睡前阅读', taskDate: '2026-12-06', dueAt, repeatRule: 'daily' });
  const eventFor = id => ({ currentTarget: { dataset: { id } } });
  const plans = voice.openPage('plans');
  const adding = plans.addCalendar(eventFor(task.id));
  assert.equal(voice.repeatCalendarRequests.length, 1);
  const request = voice.repeatCalendarRequests[0];
  assert.equal(request.startTime, dueAt / 1000);
  assert.equal(request.repeatInterval, 'day');
  assert.equal(request.alarmOffset, 900);
  assert.equal(request.repeatEndTime, undefined);
  request.success();
  await adding;

  const today = voice.openPage('today');
  assert.equal(todayGroup(today, 'today')[0].id, task.id);
  voice.failStorageWrite('xiaochao.tasks.v1');
  today.toggleTask(eventFor(task.id));
  assert.deepEqual(voice.repo.listTasks().map(item => [item.id, item.status]), [[task.id, 'pending']]);
  voice.failStorageWrite(undefined);
  today.toggleTask(eventFor(task.id));
  assert.equal(voice.modals.length, 0);
  const [finished, tomorrow] = voice.repo.listTasks();
  assert.equal(finished.status, 'completed');
  assert.equal(tomorrow.status, 'pending');
  assert.equal(tomorrow.taskDate, '2026-12-07');
  assert.equal(tomorrow.dueAt, new Date(2026, 11, 7, 22).getTime());
  assert.equal(tomorrow.repeatSeriesId, task.id);
  plans.setFilter({ currentTarget: { dataset: { value: 'future' } } });
  assert.equal(openPlanReminders(plans, tomorrow.id).calendar.label, '已添加重复日历');
  assert.equal(plans.data.tasks[0].reminderSummary, '日历提前 15 分钟');
  await plans.addCalendar(eventFor(tomorrow.id));
  assert.equal(voice.repeatCalendarRequests.length, 1);
  assert.equal(voice.calendarRequests.length, 0);

  today.toggleTask(eventFor(task.id));
  today.toggleTask(eventFor(task.id));
  assert.equal(voice.repo.listTasks().length, 2);
  assert.equal(voice.modals.length, 0);
});

test('每周按七天续排，改期或停止时提示操作原重复日历系列', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(2026, 11, 6, 11) });
  const voice = createVoicePanel();
  const dueAt = new Date(2026, 11, 6, 11, 3).getTime();
  const repeatEndAt = new Date(2026, 11, 31, 23, 59).getTime();
  const task = voice.repo.saveTask({
    title: '每周复盘', taskDate: '2026-12-06', dueAt, repeatRule: 'weekly', repeatEndAt
  });
  const eventFor = id => ({ currentTarget: { dataset: { id } } });
  const plans = voice.openPage('plans');
  const adding = plans.addCalendar(eventFor(task.id));
  const request = voice.repeatCalendarRequests[0];
  assert.equal(request.repeatInterval, 'week');
  assert.equal(request.alarmOffset, 0);
  assert.equal(request.repeatEndTime, repeatEndAt / 1000);
  request.success();
  await adding;

  plans.toggleTask(eventFor(task.id));
  assert.equal(voice.modals.length, 0);
  const next = voice.repo.listTasks().find(item => item.id !== task.id);
  assert.equal(next.taskDate, '2026-12-13');
  assert.equal(next.dueAt, new Date(2026, 11, 13, 11, 3).getTime());
  const event = eventFor(next.id);
  plans.editTask(event);
  plans.onTime({ detail: { value: '12:00' } });
  plans.saveTask();
  assert.match(voice.modals.at(-1).content, /更新原重复系列 「每周复盘」.*11:03/);
  assert.equal(voice.repeatCalendarRequests.length, 1);

  voice.setModalConfirm(false);
  plans.removeTask(event);
  assert.match(voice.modals.at(-1).content, /删除原重复系列/);
  assert.equal(voice.repo.listTasks().length, 2);
  voice.setModalConfirm(true);
  plans.editTask(event);
  plans.onRepeat({ detail: { value: '0' } });
  plans.saveTask();
  assert.equal(voice.modals.at(-1).title, '已停止重复');
  assert.match(voice.modals.at(-1).content, /删除原重复系列/);
  assert.equal(voice.repo.listTasks().find(item => item.id === next.id).repeatRule, 'none');

  plans.checkCalendar(event);
  assert.match(voice.modals.at(-1).content, /请先在手机日历删除原重复系列/);
  plans.toggleTask(event);
  assert.equal(voice.repo.listTasks().length, 2);
});

test('多天未打开后只续出今天的一条，保留逾期任务和原手机日历系列', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(2026, 11, 6, 11) });
  const storage = new Map();
  const voice = createVoicePanel(storage);
  const task = voice.repo.saveTask({
    title: '睡前阅读', taskDate: '2026-12-06', dueAt: new Date(2026, 11, 6, 22).getTime(), repeatRule: 'daily'
  });
  const event = { currentTarget: { dataset: { id: task.id } } };
  const adding = voice.openPage('plans').addCalendar(event);
  voice.repeatCalendarRequests[0].success();
  await adding;
  const calendarKey = `xiaochao.phone-calendar.v1.${task.id}`;
  const originalCalendar = structuredClone(storage.get(calendarKey));
  voice.showApp();
  assert.equal(voice.repo.listTasks().length, 1);

  t.mock.timers.setTime(new Date(2026, 11, 10, 11).getTime());
  const reopened = createVoicePanel(storage);
  reopened.showApp();
  const [missed, current] = reopened.repo.listTasks();
  assert.deepEqual(reopened.repo.listTasks().map(item => item.taskDate), ['2026-12-06', '2026-12-10']);
  assert.equal(missed.status, 'pending');
  assert.equal(current.dueAt, new Date(2026, 11, 10, 22).getTime());
  assert.equal(current.repeatSeriesId, task.id);
  const today = reopened.openPage('today');
  assert.equal(todayGroup(today, 'overdue')[0].id, task.id);
  assert.match(todayGroup(today, 'today').find(item => item.id === current.id).displayDate, /今天 22:00/);
  assert.equal(openPlanReminders(reopened.openPage('plans'), current.id).calendar.status, 'added');

  const beforeReopen = reopened.repo.listTasks();
  reopened.showApp();
  assert.deepEqual(reopened.repo.listTasks(), beforeReopen);
  today.toggleTask(event);
  assert.equal(reopened.repo.listTasks().length, 2);
  assert.equal(reopened.repo.listTasks()[0].status, 'completed');
  assert.deepEqual(storage.get(calendarKey), originalCalendar);
  assert.equal(reopened.repeatCalendarRequests.length, 0);
});

test('每周续到原星期几，停止或到期的重复计划不再续排', t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(2026, 11, 24, 9) });
  const voice = createVoicePanel();
  const anchor = { taskDate: '2026-12-07', timePeriod: '上午', repeatRule: 'weekly' };
  const weekly = voice.repo.saveTask({ ...anchor, title: '每周复盘' });
  const ended = voice.repo.saveTask({ ...anchor, title: '已到期', repeatEndAt: new Date(2026, 11, 14).getTime() });
  const stopped = voice.repo.saveTask({ ...anchor, title: '已停止' });
  voice.repo.removeTask(stopped.id);

  voice.showApp();
  voice.showApp();
  const following = voice.repo.listTasks().find(item => item.repeatSeriesId === weekly.id);
  assert.equal(following.taskDate, '2026-12-28');
  assert.equal(following.timePeriod, '上午');
  assert.equal(voice.repo.listTasks().filter(item => item.repeatSeriesId === weekly.id).length, 1);
  assert.ok(!voice.repo.listTasks().some(item => item.repeatSeriesId === ended.id || item.repeatSeriesId === stopped.id));

  t.mock.timers.setTime(new Date(2026, 11, 28, 9).getTime());
  voice.showApp();
  assert.equal(voice.repo.listTasks().filter(item => item.repeatSeriesId === weekly.id).length, 1);
  t.mock.timers.setTime(new Date(2027, 0, 4, 9).getTime());
  voice.showApp();
  assert.deepEqual(voice.repo.listTasks().filter(item => item.repeatSeriesId === weekly.id).map(item => item.taskDate),
    ['2026-12-28', '2027-01-04']);
});

test('续排失败可重试，恢复过的同系列计划按已有日期去重', t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(2026, 11, 10, 10) });
  const storage = new Map([['xiaochao.active-storage.v1', '.restore']]);
  const voice = createVoicePanel(storage);
  const overdue = voice.repo.saveTask({ title: '读书', taskDate: '2026-12-07', repeatRule: 'daily' });
  const key = 'xiaochao.tasks.v1.restore';
  voice.failStorageWrite(key);
  assert.throws(() => voice.repo.advanceOverdueRepeats(), /storage write failed/);
  assert.deepEqual(storage.get(key), [overdue]);

  voice.failStorageWrite(undefined);
  voice.repo.saveTask({ title: '读书', taskDate: '2026-12-10', repeatRule: 'daily', repeatSeriesId: overdue.id });
  voice.showApp();
  assert.deepEqual(voice.repo.listTasks().map(item => [item.taskDate, Boolean(item.repeatAdvanced)]),
    [['2026-12-07', true], ['2026-12-10', false]]);
  assert.equal(storage.has('xiaochao.tasks.v1'), false);
});

test('今日按优先级与时间列出待办，逾期单列，今天完成的计划可折叠查看', async t => {
  const now = new Date(2026, 11, 6, 10);
  t.mock.timers.enable({ apis: ['Date'], now });
  const diary = createVoicePanel();
  const today = '2026-12-06';
  const pending = (title, hour, priority) => diary.repo.saveTask({
    title, taskDate: today, dueAt: hour ? new Date(2026, 11, 6, hour).getTime() : null, priority
  });
  const normalLater = pending('普通晚间计划', 22, 'normal');
  const importantLater = pending('重要晚间计划', 21, 'high');
  const allDay = pending('普通全天计划', null, 'normal');
  const importantEarly = pending('重要下午计划', 18, 'high');
  const normalEarly = pending('普通中午计划', 12, 'normal');
  const importantAllDay = pending('重要全天计划', null, 'high');
  const missed = pending('今早逾期的计划', 9, 'high');
  const old = diary.repo.saveTask({ title: '昨天逾期的计划', taskDate: '2026-12-05', repeatRule: 'daily' });
  const finished = diary.repo.saveTask({ title: '今天完成昨天的计划', taskDate: '2026-12-05',
    status: 'completed', completedAt: now.getTime() });
  const legacyFinished = diary.repo.saveTask({ title: '没有完成时刻的旧记录', taskDate: today, status: 'completed' });
  diary.repo.saveTask({ title: '昨天已完成', taskDate: today, status: 'completed',
    completedAt: new Date(2026, 11, 5, 18).getTime() });
  diary.repo.saveTask({ title: '已跳过', taskDate: today, status: 'skipped' });
  diary.repo.saveTask({ title: '明日计划', taskDate: '2026-12-07' });
  const page = diary.openPage('today');
  const ids = group => todayGroup(page, group).map(task => task.id);

  assert.deepEqual(page.data.planGroups.map(group => group.title), ['今天要做', '已逾期', '已完成']);
  assert.deepEqual(ids('today'), [importantEarly.id, importantLater.id, importantAllDay.id, normalEarly.id, normalLater.id, allDay.id]);
  assert.deepEqual(ids('overdue'), [old.id, missed.id]);
  assert.equal(todayGroup(page, 'overdue')[0].canSkip, true);
  assert.equal(todayGroup(page, 'overdue')[1].canMoveToToday, true);
  assert.deepEqual(ids('completed'), [finished.id, legacyFinished.id]);
  assert.equal(page.data.completedExpanded, false);
  assert.equal(page.data.done, 2);
  assert.equal(page.data.totalPlans, 10);
  page.toggleCompletedPlans();
  assert.equal(page.data.completedExpanded, true);

  const event = { currentTarget: { dataset: { id: missed.id } } };
  await page.toggleTask(event);
  assert.deepEqual(ids('overdue'), [old.id]);
  assert.ok(ids('completed').includes(missed.id));
  assert.equal(page.data.done, 3);
  assert.equal(page.data.completedExpanded, true);
  await page.toggleTask(event);
  assert.deepEqual(ids('overdue'), [old.id, missed.id]);
  assert.equal(page.data.done, 2);
  page.toggleCompletedPlans();
  assert.equal(page.data.completedExpanded, false);
});

test('今日只给逾期单次计划显示改期入口，保留未到的时间和全天安排', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(2026, 11, 6, 10) });
  const diary = createVoicePanel();
  const oldDate = '2026-12-05';
  const timed = diary.repo.saveTask({ title: '交报告', note: '带附件', priority: 'high', taskDate: oldDate,
    dueAt: new Date(2026, 11, 5, 14, 30).getTime() });
  const allDay = diary.repo.saveTask({ title: '整理照片', taskDate: oldDate });
  const period = diary.repo.saveTask({ title: '读书', timePeriod: '晚上', taskDate: oldDate });
  const excluded = [
    diary.repo.saveTask({ title: '每日重复', taskDate: oldDate, repeatRule: 'daily' }),
    diary.repo.saveTask({ title: '已完成', taskDate: oldDate, status: 'completed' }),
    diary.repo.saveTask({ title: '已跳过', taskDate: oldDate, status: 'skipped' }),
    diary.repo.saveTask({ title: '明日计划', taskDate: '2026-12-07' }),
    diary.repo.saveTask({ title: '今日未逾期', taskDate: '2026-12-06' }),
    diary.repo.saveTask({ title: '已删除', taskDate: oldDate, deletedAt: Date.now() })
  ];
  const page = diary.openPage('today');
  const move = task => page.moveTaskToToday({ currentTarget: { dataset: { id: task.id } } });
  assert.deepEqual(todayGroup(page, 'overdue').filter(task => task.canMoveToToday).map(task => task.id), [timed.id, allDay.id, period.id]);
  await Promise.all([move(timed), move(timed)]);
  await move(timed);
  await move(allDay);
  await move(period);
  for (const task of excluded) await move(task);

  const tasks = diary.repo.listTasks(true);
  assert.equal(tasks.length, 3 + excluded.length);
  const byId = id => tasks.find(task => task.id === id);
  const moved = byId(timed.id);
  assert.equal(moved.version, timed.version + 1);
  assert.equal(moved.clientRequestId, timed.clientRequestId);
  assert.equal(moved.taskDate, '2026-12-06');
  assert.equal(moved.dueAt, new Date(2026, 11, 6, 14, 30).getTime());
  assert.equal(moved.priority, 'high');
  assert.equal(moved.note, '带附件');
  assert.equal(byId(allDay.id).taskDate, '2026-12-06');
  assert.equal(byId(allDay.id).dueAt, null);
  assert.equal(byId(period.id).taskDate, '2026-12-06');
  assert.equal(byId(period.id).timePeriod, '晚上');
  for (const task of excluded) assert.deepEqual(byId(task.id), task);
  assert.ok(!todayGroup(page, 'overdue').some(task => task.canMoveToToday));
  assert.ok(todayGroup(page, 'today').some(task => task.id === timed.id));
});

test('原时间已过须确认今天的新时间，取消和跨天确认都不改原计划', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(2026, 11, 6, 10) });
  const diary = createVoicePanel();
  const task = diary.repo.saveTask({ title: '寄信', taskDate: '2026-12-06',
    dueAt: new Date(2026, 11, 6, 9).getTime() });
  const page = diary.openPage('today');
  const dataset = { id: task.id };
  const open = () => page.moveTaskToToday({ currentTarget: { dataset } });
  const confirm = () => page.moveTaskToToday({ currentTarget: { dataset: { ...dataset, confirmTime: true } } });
  const select = value => page.changeTodayMoveTime({ currentTarget: { dataset }, detail: { value } });
  await open();
  await open();
  assert.equal(page.data.todayMoveTime.earliest, '10:01');
  assert.deepEqual(diary.repo.listTasks()[0], task);
  page.cancelTodayMove();
  await confirm();
  assert.deepEqual(diary.repo.listTasks()[0], task);

  await open();
  select('10:00');
  await confirm();
  assert.deepEqual(diary.repo.listTasks()[0], task);
  assert.equal(page.data.todayMoveTime.time, '10:01');
  t.mock.timers.setTime(new Date(2026, 11, 7, 0, 10).getTime());
  await confirm();
  assert.deepEqual(diary.repo.listTasks()[0], task);
  assert.equal(page.data.todayMoveTime, null);

  t.mock.timers.setTime(new Date(2026, 11, 7, 10).getTime());
  await open();
  select('11:30');
  await confirm();
  assert.equal(diary.repo.listTasks().length, 1);
  assert.equal(diary.repo.listTasks()[0].dueAt, new Date(2026, 11, 7, 11, 30).getTime());
  assert.equal(todayGroup(page, 'today')[0].canMoveToToday, false);
});

test('逾期计划改到今天沿用待发送微信授权，提示手动处理手机日历原事件', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(2026, 11, 5, 17) });
  const diary = createVoicePanel();
  const dueAt = new Date(2026, 11, 5, 18).getTime();
  const original = { token: 'old-grant', dueAt, status: 'queued' };
  const task = diary.repo.saveTask({ title: '准备材料', taskDate: '2026-12-05', dueAt,
    priority: 'high', wechatReminder: original });
  const newDueAt = new Date(2026, 11, 6, 20).getTime();
  let remote = original;
  let attempts = 0;
  diary.setReminderService(request => {
    if (request.action === 'statuses') return { ok: true, reminders: [{ ...remote, taskId: task.id }] };
    assert.equal(request.action, 'reschedule');
    assert.equal(request.taskId, task.id);
    assert.equal(request.previousToken, original.token);
    assert.equal(request.dueAt, newDueAt);
    if (++attempts === 1) {
      remote = { token: request.token, dueAt: request.dueAt, status: 'queued' };
      throw new Error('响应中断');
    }
    assert.equal(request.token, remote.token);
    return { ok: true, reminder: remote };
  });
  const event = { currentTarget: { dataset: { id: task.id } } };
  const adding = diary.openPage('plans').addCalendar(event);
  diary.calendarRequests[0].success();
  await adding;

  t.mock.timers.setTime(new Date(2026, 11, 6, 19).getTime());
  const page = diary.openPage('today');
  await page.moveTaskToToday(event);
  page.changeTodayMoveTime({ ...event, detail: { value: '20:00' } });
  await page.moveTaskToToday({ currentTarget: { dataset: { id: task.id, confirmTime: true } } });
  assert.equal(diary.repo.listTasks()[0].dueAt, dueAt);
  assert.equal(diary.repo.listTasks()[0].wechatReminder.pendingEdit.time, '20:00');
  await page.moveTaskToToday(event);
  assert.equal(attempts, 2);
  assert.equal(diary.subscriptionRequests(), 0);
  assert.equal(diary.repo.listTasks().length, 1);
  assert.deepEqual(diary.repo.listTasks()[0].wechatReminder, remote);
  assert.equal(todayGroup(page, 'today')[0].displayDate, '今天 20:00');
  assert.equal(diary.calendarRequests.length, 1);
  assert.equal(diary.modals.at(-1).title, '已改到今天');
  assert.match(diary.modals.at(-1).content, /手机日历更新原事件 .*2026-12-05 18:00/);
});

test('今日确认后只跳过逾期单次计划，原记录归入已跳过且完成数不增加', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(2026, 11, 6, 10) });
  const storage = new Map();
  const diary = createVoicePanel(storage);
  const task = diary.repo.saveTask({ title: '整理照片', taskDate: '2026-12-05', priority: 'high', note: '挑十张' });
  const repeat = diary.repo.saveTask({ title: '每周复盘', taskDate: '2026-12-05', repeatRule: 'weekly' });
  const future = diary.repo.saveTask({ title: '今天的计划', taskDate: '2026-12-06' });
  const completed = diary.repo.saveTask({ title: '交报告', taskDate: '2026-12-06', status: 'completed', completedAt: Date.now() });
  const page = diary.openPage('today');
  const skip = item => page.skipSinglePlan({ currentTarget: { dataset: { id: item.id } } });
  await skip(repeat);
  await skip(future);
  await skip(completed);
  assert.equal(diary.modals.length, 0);
  assert.equal(diary.repo.skipSinglePlan(repeat.id), false);
  assert.equal(diary.repo.skipSinglePlan(future.id), false);

  diary.setModalConfirm(false);
  await skip(task);
  assert.deepEqual(diary.repo.listTasks().find(item => item.id === task.id), task);
  assert.equal(page.data.done, 1);
  diary.setModalConfirm(true);
  await Promise.all([skip(task), skip(task)]);
  await skip(task);
  assert.equal(diary.modals.filter(modal => modal.confirmText === '跳过').length, 2);
  assert.equal(page.data.done, 1);
  assert.ok(page.data.planGroups.every(group => !group.tasks.some(item => item.id === task.id)));

  const reopened = createVoicePanel(storage);
  assert.equal(reopened.repo.listTasks(true).length, 4);
  const plans = reopened.openPage('plans');
  plans.setFilter({ currentTarget: { dataset: { value: 'skipped' } } });
  assert.equal(plans.data.tasks.length, 1);
  const original = reopened.repo.listTasks().find(item => item.id === task.id);
  assert.deepEqual(original, { ...task, status: 'skipped', completedAt: null, version: task.version + 1 });
  assert.equal(plans.data.tasks[0].id, original.id);
  assert.equal(reopened.openPage('profile').data.monthDone, 1);
});

test('跳过时取消待发送的微信提醒，失败可重试，原日历提示保留至手动处理', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(2026, 11, 6, 10) });
  const storage = new Map();
  const diary = createVoicePanel(storage);
  const dueAt = new Date(2026, 11, 6, 11).getTime();
  const task = diary.repo.saveTask({ title: '寄材料', taskDate: '2026-12-06', priority: 'high', dueAt,
    wechatReminder: { token: 'skip-reminder', status: 'queued', dueAt } });
  let remote = task.wechatReminder;
  let attempts = 0;
  diary.setReminderService(request => {
    if (request.action === 'statuses') return { ok: true, reminders: [{ ...remote, taskId: task.id }] };
    assert.equal(request.action, 'cancel');
    assert.equal(request.taskId, task.id);
    assert.equal(request.token, task.wechatReminder.token);
    remote = { ...remote, status: 'cancelled' };
    if (++attempts === 1) throw new Error('取消结果未能返回');
    return { ok: true, reminder: remote };
  });
  const event = { currentTarget: { dataset: { id: task.id } } };
  const adding = diary.openPage('plans').addCalendar(event);
  diary.calendarRequests[0].success();
  await adding;
  const calendarKey = `xiaochao.phone-calendar.v1.${task.id}`;
  const calendar = structuredClone(storage.get(calendarKey));
  t.mock.timers.setTime(new Date(2026, 11, 6, 12).getTime());
  const today = diary.openPage('today');

  diary.setModalConfirm(false);
  await today.skipSinglePlan(event);
  assert.equal(attempts, 0);
  diary.setModalConfirm(true);
  await today.skipSinglePlan(event);
  assert.equal(attempts, 1);
  assert.equal(diary.repo.listTasks()[0].status, 'pending');
  assert.equal(diary.modals.at(-1).title, '暂时无法跳过');
  assert.ok(todayGroup(today, 'overdue').some(item => item.id === task.id));
  await today.skipSinglePlan(event);
  assert.equal(attempts, 2);
  assert.equal(diary.repo.listTasks()[0].status, 'skipped');
  assert.equal(diary.repo.listTasks()[0].wechatReminder.status, 'cancelled');
  assert.equal(diary.subscriptionRequests(), 0);
  assert.equal(diary.modals.at(-1).title, '已跳过');
  assert.match(diary.modals.at(-1).content, /手机日历关闭提醒或删除原事件.*2026-12-06 11:00/);
  assert.match(diary.modals.at(-1).content, /微信提醒已取消/);
  assert.deepEqual(storage.get(calendarKey), calendar);
  assert.equal(diary.calendarRequests.length, 1);

  const plans = diary.openPage('plans');
  assert.match(openPlanReminders(plans, task.id).calendar.help, /关闭提醒或删除原事件/);
  plans.checkCalendar(event);
  assert.equal(storage.has(calendarKey), false);
  assert.equal(plans.data.reminderSettings.calendar.label, '已跳过');
});

test('已跳过的单次计划可恢复到明天，跨年保留原记录，提醒等用户重新设置', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(2026, 11, 31, 9) });
  const storage = new Map();
  const diary = createVoicePanel(storage);
  const dueAt = new Date(2026, 11, 31, 10, 30).getTime();
  const task = diary.repo.saveTask({
    title: '交材料', note: '附原表', priority: 'high', taskDate: '2026-12-31', dueAt,
    wechatReminder: { token: 'cancelled-grant', status: 'cancelled', dueAt }
  });
  const newDueAt = new Date(2027, 0, 1, 10, 30).getTime();
  let remote = task.wechatReminder;
  let scheduled = 0;
  diary.setReminderService(request => {
    if (request.action === 'statuses') return { ok: true, reminders: [{ ...remote, taskId: task.id }] };
    assert.equal(request.action, 'schedule');
    assert.equal(request.taskId, task.id);
    assert.equal(request.previousToken, task.wechatReminder.token);
    assert.equal(request.dueAt, newDueAt);
    scheduled++;
    remote = { token: request.token, dueAt: request.dueAt, status: 'queued' };
    return { ok: true, reminder: remote };
  });
  const page = diary.openPage('plans');
  const event = { currentTarget: { dataset: { id: task.id } } };
  const adding = page.addCalendar(event);
  diary.calendarRequests[0].success();
  await adding;
  t.mock.timers.setTime(new Date(2026, 11, 31, 20).getTime());
  assert.equal(diary.repo.skipSinglePlan(task.id), true);
  page.setFilter({ currentTarget: { dataset: { value: 'skipped' } } });
  assert.equal(page.data.tasks[0].canRestore, true);
  page.openRestorePlan(event);
  assert.equal(page.data.restorePlan.needsTime, true);
  page.chooseRestoreDay({ currentTarget: { dataset: { day: 'tomorrow' } } });
  assert.equal(page.data.restorePlan.time, '10:30');
  await Promise.all([page.confirmRestorePlan(), page.confirmRestorePlan()]);

  const restored = diary.repo.listTasks()[0];
  assert.equal(diary.repo.listTasks().length, 1);
  assert.equal(restored.id, task.id);
  assert.equal(restored.clientRequestId, task.clientRequestId);
  assert.equal(restored.version, task.version + 2);
  assert.equal(restored.status, 'pending');
  assert.equal(restored.completedAt, null);
  assert.equal(restored.title, task.title);
  assert.equal(restored.note, task.note);
  assert.equal(restored.priority, 'high');
  assert.equal(restored.taskDate, '2027-01-01');
  assert.equal(restored.dueAt, newDueAt);
  assert.equal(page.data.filter, 'future');
  assert.equal(diary.subscriptionRequests(), 0);
  assert.equal(scheduled, 0);
  assert.equal(diary.calendarRequests.length, 1);
  assert.equal(diary.modals.at(-1).title, '已恢复待办');
  assert.match(diary.modals.at(-1).content, /手机日历更新原事件 .*2026-12-31 10:30/);

  const reminders = openPlanReminders(page, task.id);
  assert.equal(reminders.calendar.label, '原日历事件待处理');
  assert.equal(reminders.wechat.setLabel, '重新授权');
  await page.enableWechatReminder(event);
  assert.equal(diary.subscriptionRequests(), 1);
  assert.equal(scheduled, 1);
  assert.deepEqual(diary.repo.listTasks()[0].wechatReminder, remote);
});

test('恢复到今天时只在原时刻已过后要求选新时间，全天和时段直接保留', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(2026, 11, 6, 10) });
  const diary = createVoicePanel();
  const oldDate = '2026-12-05';
  const createArchived = fields => diary.repo.saveTask({ status: 'skipped', taskDate: oldDate, ...fields });
  const past = createArchived({ title: '寄信', dueAt: new Date(2026, 11, 5, 9).getTime() });
  const later = createArchived({ title: '购物', dueAt: new Date(2026, 11, 5, 18).getTime() });
  const allDay = createArchived({ title: '整理照片' });
  const period = createArchived({ title: '读书', timePeriod: '晚上' });
  const repeat = createArchived({ title: '重复待办', repeatRule: 'weekly' });
  const deleted = createArchived({ title: '已删除记录', deletedAt: Date.now() });
  const page = diary.openPage('plans');
  const open = task => page.openRestorePlan({ currentTarget: { dataset: { id: task.id } } });
  const find = task => diary.repo.listTasks(true).find(item => item.id === task.id);
  page.setFilter({ currentTarget: { dataset: { value: 'skipped' } } });
  assert.deepEqual(page.data.tasks.filter(item => item.canRestore).map(item => item.id), [past, later, allDay, period].map(item => item.id));
  open(repeat);
  open(deleted);
  assert.equal(page.data.restorePlan, null);
  assert.equal(diary.repo.restoreSkippedSinglePlan(repeat.id, '2026-12-06', ''), undefined);

  open(past);
  assert.equal(page.data.restorePlan.time, '');
  assert.equal(page.data.restorePlan.earliest, '10:01');
  await page.confirmRestorePlan();
  page.closeRestorePlan();
  assert.deepEqual(find(past), past);
  open(past);
  page.chooseRestoreTime({ detail: { value: '10:15' } });
  t.mock.timers.setTime(new Date(2026, 11, 6, 10, 20).getTime());
  await page.confirmRestorePlan();
  assert.equal(page.data.restorePlan.time, '');
  assert.deepEqual(find(past), past);
  page.chooseRestoreTime({ detail: { value: '11:45' } });
  await page.confirmRestorePlan();
  assert.equal(find(past).dueAt, new Date(2026, 11, 6, 11, 45).getTime());

  open(later);
  assert.equal(page.data.restorePlan.needsTime, false);
  assert.equal(page.data.restorePlan.time, '18:00');
  await page.confirmRestorePlan();
  assert.equal(find(later).dueAt, new Date(2026, 11, 6, 18).getTime());

  open(allDay);
  assert.equal(page.data.restorePlan.timeLabel, '全天');
  diary.failStorageWrite('xiaochao.tasks.v1');
  await page.confirmRestorePlan();
  assert.deepEqual(find(allDay), allDay);
  diary.failStorageWrite(undefined);
  await page.confirmRestorePlan();
  assert.equal(find(allDay).dueAt, null);
  open(period);
  assert.equal(page.data.restorePlan.timeLabel, '晚上');
  await page.confirmRestorePlan();
  assert.equal(find(period).timePeriod, '晚上');
  assert.equal(page.data.filter, 'today');
  for (const task of [past, later, allDay, period]) {
    assert.equal(find(task).status, 'pending');
    assert.equal(find(task).taskDate, '2026-12-06');
  }
  assert.deepEqual(find(repeat), repeat);
  assert.deepEqual(find(deleted), deleted);
  assert.equal(diary.repo.listTasks(true).length, 6);
});

test('恢复到明天可以改选时刻，全天计划仍只选日期', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(2026, 11, 6, 12) });
  const diary = createVoicePanel();
  const task = diary.repo.saveTask({ title: '准备材料', taskDate: '2026-12-05', status: 'skipped', priority: 'high',
    dueAt: new Date(2026, 11, 5, 16, 30).getTime() });
  const allDay = diary.repo.saveTask({ title: '整理照片', taskDate: '2026-12-05', status: 'skipped' });
  const page = diary.openPage('plans');
  const open = plan => page.openRestorePlan({ currentTarget: { dataset: { id: plan.id } } });
  const pickTomorrow = () => page.chooseRestoreDay({ currentTarget: { dataset: { day: 'tomorrow' } } });

  open(task);
  assert.equal(page.data.restorePlan.canChooseTime, false);
  pickTomorrow();
  assert.equal(page.data.restorePlan.canChooseTime, true);
  assert.equal(page.data.restorePlan.time, '16:30');
  assert.equal(page.data.restorePlan.earliest, '00:00');
  page.chooseRestoreTime({ detail: { value: '00:00' } });
  await page.confirmRestorePlan();
  const restored = diary.repo.listTasks().find(item => item.id === task.id);
  assert.equal(restored.status, 'pending');
  assert.equal(restored.taskDate, '2026-12-07');
  assert.equal(restored.dueAt, new Date(2026, 11, 7, 0, 0).getTime());
  assert.equal(restored.priority, 'high');
  assert.equal(restored.clientRequestId, task.clientRequestId);

  open(allDay);
  pickTomorrow();
  assert.equal(page.data.restorePlan.canChooseTime, false);
  assert.equal(page.data.restorePlan.timeLabel, '全天');
  await page.confirmRestorePlan();
  const restoredAllDay = diary.repo.listTasks().find(item => item.id === allDay.id);
  assert.equal(restoredAllDay.status, 'pending');
  assert.equal(restoredAllDay.taskDate, '2026-12-07');
  assert.equal(restoredAllDay.dueAt, null);
  assert.equal(diary.repo.listTasks().length, 2);
});

test('待办恢复弹层跨过午夜时刷新日期并保留所选新时刻', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(2026, 11, 6, 23, 59) });
  const diary = createVoicePanel();
  const task = diary.repo.saveTask({ title: '买菜', taskDate: '2026-12-05', status: 'skipped',
    dueAt: new Date(2026, 11, 5, 18, 30).getTime() });
  const page = diary.openPage('plans');
  page.openRestorePlan({ currentTarget: { dataset: { id: task.id } } });
  assert.equal(page.data.restorePlan.needsTime, true);
  assert.equal(page.data.restorePlan.earliest, '');
  await page.confirmRestorePlan();
  assert.deepEqual(diary.repo.listTasks()[0], task);
  page.chooseRestoreDay({ currentTarget: { dataset: { day: 'tomorrow' } } });
  page.chooseRestoreTime({ detail: { value: '07:30' } });
  assert.equal(page.data.restorePlan.date, '2026-12-07');
  t.mock.timers.setTime(new Date(2026, 11, 7, 0, 1).getTime());
  await page.confirmRestorePlan();
  assert.deepEqual(diary.repo.listTasks()[0], task);
  assert.equal(page.data.restorePlan.date, '2026-12-08');
  assert.equal(page.data.restorePlan.time, '07:30');
  await page.confirmRestorePlan();
  assert.equal(diary.repo.listTasks()[0].dueAt, new Date(2026, 11, 8, 7, 30).getTime());
});

test('微信提醒已进入发送流程时，跳过后提示查看服务通知', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(2026, 11, 6, 12) });
  const diary = createVoicePanel();
  const dueAt = new Date(2026, 11, 6, 11).getTime();
  const reminder = { token: 'sending-reminder', dueAt, status: 'sending' };
  const task = diary.repo.saveTask({
    title: '提交报告', taskDate: '2026-12-06', dueAt, priority: 'high', wechatReminder: reminder
  });
  diary.setReminderService(request => request.action === 'statuses'
    ? { ok: true, reminders: [{ ...reminder, taskId: task.id }] }
    : { ok: true, reminder });
  const page = diary.openPage('today');
  await page.skipSinglePlan({ currentTarget: { dataset: { id: task.id } } });
  assert.equal(diary.repo.listTasks()[0].status, 'skipped');
  assert.equal(diary.repo.listTasks()[0].wechatReminder.status, 'sending');
  assert.equal(diary.modals.at(-1).title, '已跳过');
  assert.match(diary.modals.at(-1).content, /服务通知/);
});

test('从今日跳过已经续排的逾期任务，单独留档并保留同一个日历系列', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(2026, 11, 6, 11) });
  const storage = new Map();
  const voice = createVoicePanel(storage);
  const task = voice.repo.saveTask({
    title: '睡前阅读', taskDate: '2026-12-06', dueAt: new Date(2026, 11, 6, 22).getTime(), repeatRule: 'daily'
  });
  const event = { currentTarget: { dataset: { id: task.id } } };
  const adding = voice.openPage('plans').addCalendar(event);
  voice.repeatCalendarRequests[0].success();
  await adding;
  const calendarKey = `xiaochao.phone-calendar.v1.${task.id}`;
  const originalCalendar = structuredClone(storage.get(calendarKey));

  t.mock.timers.setTime(new Date(2026, 11, 7, 11).getTime());
  voice.showApp();
  const next = voice.repo.listTasks().find(item => item.repeatSeriesId === task.id);
  voice.repo.saveTask({ title: '交报告', status: 'completed', completedAt: Date.now() });
  const today = voice.openPage('today');
  assert.equal(todayGroup(today, 'overdue').find(item => item.id === task.id).canSkip, true);
  assert.equal(todayGroup(today, 'today').find(item => item.id === next.id).canSkip, false);
  today.skipTask(event);
  assert.ok(today.data.planGroups.every(group => !group.tasks.some(item => item.id === task.id)));
  assert.equal(today.data.done, 1);
  const profile = voice.openPage('profile');
  assert.equal(profile.data.monthDone, 1);
  assert.equal(profile.data.donePercent, 50);

  const reopened = createVoicePanel(storage);
  reopened.showApp();
  const plans = reopened.openPage('plans');
  plans.setFilter({ currentTarget: { dataset: { value: 'overdue' } } });
  assert.deepEqual(plans.data.tasks, []);
  plans.setFilter({ currentTarget: { dataset: { value: 'completed' } } });
  assert.deepEqual(plans.data.tasks.map(item => item.title), ['交报告']);
  plans.setFilter({ currentTarget: { dataset: { value: 'skipped' } } });
  assert.equal(plans.data.tasks.length, 1);
  assert.equal(plans.data.tasks[0].id, task.id);
  assert.equal(plans.data.tasks[0].status, 'skipped');
  assert.equal(plans.data.tasks[0].completedAt, null);
  plans.toggleTask(event);
  plans.skipTask(event);
  assert.equal(reopened.repo.backupRecords().tasks.find(item => item.id === task.id).status, 'skipped');
  assert.equal(reopened.repo.listTasks().filter(item => item.repeatSeriesId === task.id).length, 1);
  assert.equal(reopened.repo.listTasks().find(item => item.id === next.id).dueAt, next.dueAt);
  assert.deepEqual(storage.get(calendarKey), originalCalendar);
  assert.equal(reopened.repeatCalendarRequests.length, 0);
});

test('从计划页跳过同日已逾期的每周待办，只生成下一次并支持保存失败重试', t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(2026, 11, 6, 11) });
  const voice = createVoicePanel();
  const dueAt = new Date(2026, 11, 6, 10).getTime();
  const eventFor = id => ({ currentTarget: { dataset: { id } } });
  const task = voice.repo.saveTask({ title: '每周复盘', taskDate: '2026-12-06', dueAt, repeatRule: 'weekly' });
  const single = voice.repo.saveTask({ title: '一次性事项', taskDate: '2026-12-06', dueAt });
  voice.showApp();
  const plans = voice.openPage('plans');
  plans.setFilter({ currentTarget: { dataset: { value: 'overdue' } } });
  assert.deepEqual(plans.data.tasks.filter(item => item.canSkip).map(item => item.id), [task.id]);
  plans.skipTask(eventFor(single.id));
  assert.equal(voice.repo.listTasks().find(item => item.id === single.id).status, 'pending');

  voice.failStorageWrite('xiaochao.tasks.v1');
  plans.skipTask(eventFor(task.id));
  assert.equal(voice.repo.listTasks().length, 2);
  assert.equal(voice.repo.listTasks().find(item => item.id === task.id).status, 'pending');
  voice.failStorageWrite(undefined);
  plans.skipTask(eventFor(task.id));
  plans.skipTask(eventFor(task.id));

  plans.setFilter({ currentTarget: { dataset: { value: 'skipped' } } });
  assert.deepEqual(plans.data.tasks.map(item => item.id), [task.id]);
  assert.ok(voice.openPage('today').data.planGroups.every(group => !group.tasks.some(item => item.id === task.id)));
  plans.setFilter({ currentTarget: { dataset: { value: 'future' } } });
  assert.equal(plans.data.tasks.length, 1);
  assert.equal(plans.data.tasks[0].taskDate, '2026-12-13');
  assert.equal(plans.data.tasks[0].dueAt, new Date(2026, 11, 13, 10).getTime());
});

test('拒绝麦克风授权时保留重试入口，取消录音时不会调用识别服务', async () => {
  const denied = createVoicePanel();
  denied.denyMicrophone();
  await settle();
  await denied.panel.startRecording();
  assert.equal(denied.panel.data.needsMic, true);
  assert.equal(denied.recordingStarts(), 0);

  const cancelled = createVoicePanel();
  await settle();
  await cancelled.panel.startRecording();
  cancelled.panel.close();
  await settle();
  assert.equal(cancelled.backend.requests.length, 0);
  assert.equal(cancelled.repo.listEntries().length, 0);
  assert.deepEqual(cancelled.released, ['mock-recording.mp3']);
});

test('转写遇到断网时可以重试同一段录音', async () => {
  const { panel, failTranscribe, recordingStarts, released } = createVoicePanel();
  await settle();
  failTranscribe(true);
  await panel.startRecording();
  panel.stopRecording();
  await settle();
  assert.equal(panel.data.mode, 'failed');
  assert.equal(panel.data.canRetry, true);
  assert.deepEqual(released, []);
  failTranscribe(false);
  await panel.runTranscription();
  assert.equal(panel.data.mode, 'review');
  assert.equal(recordingStarts(), 1);
  assert.deepEqual(released, ['mock-recording.mp3']);
});

test('语音云函数校验AppID并限制单用户每分钟调用频率', async () => {
  const { invoke, requests, setAppId } = createBackend();
  setAppId('other-app');
  assert.equal((await invoke({ action: 'transcribe', audio: sample })).ok, false);
  assert.equal(requests.length, 0);

  setAppId(testAppId);
  for (let i = 0; i < 8; i++) {
    assert.equal((await invoke({ action: 'transcribe', audio: sample })).ok, true);
  }
  const limited = await invoke({ action: 'transcribe', audio: sample });
  assert.equal(limited.ok, false);
  assert.match(limited.message, /过于频繁/);
  assert.equal(requests.length, 8);
});

test('系统弹出麦克风授权框触发hide时不中断首次录音', async () => {
  const voice = createVoicePanel();
  await settle();
  let releaseAuth;
  const authPending = new Promise(resolve => { releaseAuth = resolve; });
  voice.setAuthorizeHook(() => {
    voice.hide();
    return authPending;
  });
  const starting = voice.panel.startRecording();
  await settle();
  releaseAuth();
  await starting;
  assert.equal(voice.panel.data.mode, 'recording');
  assert.equal(voice.recordingStarts(), 1);
  voice.panel.close();
});

test('分享日记页预览图片触发hide与show时保留已加载内容不重复下载', async () => {
  const diary = createVoicePanel();
  const files = new Map();
  diary.enableSharePhotoFiles(files);
  const link = { shareId: 'b'.repeat(32), token: 'c'.repeat(32) };
  let readCount = 0;
  diary.setDiaryShareService(action => {
    if (action === 'read' || action?.action === 'read') readCount++;
    return { ok: true, entry: { title: '看图日记', content: '正文', date: '2026-12-07' }, photos: ['/9j/AAAA'] };
  });
  const reader = diary.openPage('shared-diary', link);
  await settle();
  assert.equal(readCount, 1);
  assert.equal(reader.data.photos.length, 1);
  const [photoPath] = reader.data.photos;
  reader.previewPhoto({ currentTarget: { dataset: { path: photoPath } } });
  reader.onHide();
  reader.onShow();
  await settle();
  assert.equal(readCount, 1);
  assert.equal(reader.data.entry.title, '看图日记');
  assert.deepEqual(reader.data.photos, [photoPath]);
});

test('计划页支持清空日期时间、编辑回显重复周期及防连点完成', async () => {
  const voice = createVoicePanel();
  const plans = voice.openPage('plans');
  const saved = voice.repo.saveTask({ title: '每周交周报', taskDate: '2026-12-08', dueAt: new Date(2099, 11, 8, 9, 0).getTime(), repeatRule: 'weekly' });
  plans.editTask({ currentTarget: { dataset: { id: saved.id } } });
  assert.equal(plans.data.repeatIndex, 2);
  plans.clearTime();
  assert.equal(plans.data.time, '');
  plans.clearDate();
  assert.equal(plans.data.taskDate, '');

  let cancelCalls = 0;
  let releaseCancel;
  const pendingCancel = new Promise(resolve => { releaseCancel = resolve; });
  voice.setReminderService(data => {
    if (data.action === 'cancel') {
      cancelCalls++;
      return pendingCancel.then(() => ({ ok: true, reminder: { token: data.token, dueAt: data.dueAt, status: 'cancelled' } }));
    }
    return { ok: true, reminders: [] };
  });
  const high = voice.repo.saveTask({
    title: '重要单次计划', taskDate: '2099-12-08', dueAt: new Date(2099, 11, 8, 10, 0).getTime(),
    priority: 'high', wechatReminder: { token: 't1', dueAt: new Date(2099, 11, 8, 10, 0).getTime(), status: 'queued' }
  });
  const first = plans.toggleTask({ currentTarget: { dataset: { id: high.id } } });
  const second = plans.toggleTask({ currentTarget: { dataset: { id: high.id } } });
  releaseCancel();
  await Promise.all([first, second]);
  assert.equal(cancelCalls, 1);
  assert.equal(voice.repo.listTasks().find(item => item.id === high.id).status, 'completed');
});

test('彻底删除日记清理无引用照片文件并拒绝用异常存储覆盖记录', () => {
  const storage = new Map();
  const voice = createVoicePanel(storage);
  const files = new Map([
    ['/local/diary-photos/unused.jpg', 'img1'],
    ['/local/diary-photos/shared.jpg', 'img2']
  ]);
  voice.enableSharePhotoFiles(files);
  const a = voice.repo.saveEntry({
    title: 'A', content: '内容A', isDraft: false,
    attachments: [
      { id: '1', filePath: '/local/diary-photos/unused.jpg', createdAt: 0 },
      { id: '2', filePath: '/local/diary-photos/shared.jpg', createdAt: 0 }
    ]
  });
  voice.repo.saveEntry({
    title: 'B', content: '内容B', isDraft: false,
    attachments: [{ id: '3', filePath: '/local/diary-photos/shared.jpg', createdAt: 0 }]
  });
  voice.repo.purgeEntry(a.id);
  assert.equal(files.has('/local/diary-photos/unused.jpg'), false);
  assert.equal(files.has('/local/diary-photos/shared.jpg'), true);

  storage.set('xiaochao.entries.v1', 'corrupted');
  assert.throws(() => voice.repo.saveEntry({ title: '新日记', content: '正文' }), /本机记录格式异常/);
  assert.equal(storage.get('xiaochao.entries.v1'), 'corrupted');
});

test('今日页和我的页默认使用中性称呼与图标，支持设置微信头像、本地昵称和失效兜底', () => {
  const voice = createVoicePanel();
  const files = new Map([
    ['/tmp/wx-avatar-1.jpg', 'avatar1'],
    ['/tmp/wx-avatar-2.jpg', 'avatar2']
  ]);
  voice.enableSharePhotoFiles(files);
  const today = voice.openPage('today');
  const profile = voice.openPage('profile');
  assert.equal(today.data.nickname, '');
  assert.equal(today.data.avatarUrl, '');
  assert.equal(profile.data.nickname, '');
  assert.equal(profile.data.avatarUrl, '');

  voice.repo.setNickname('  小抄朋友  ');
  profile.onChooseAvatar({ detail: { avatarUrl: '/tmp/wx-avatar-1.jpg' } });
  const firstAvatar = profile.data.avatarUrl;
  assert.match(firstAvatar, /^\/local\/profile-avatar\/avatar-/);
  assert.equal(files.get(firstAvatar), 'avatar1');
  today.onShow();
  profile.onShow();
  assert.equal(today.data.nickname, '小抄朋友');
  assert.equal(today.data.avatarUrl, firstAvatar);
  assert.equal(profile.data.nickname, '小抄朋友');

  profile.onChooseAvatar({ detail: { avatarUrl: '/tmp/wx-avatar-2.jpg' } });
  const secondAvatar = profile.data.avatarUrl;
  assert.notEqual(secondAvatar, firstAvatar);
  assert.equal(files.has(firstAvatar), false);
  assert.equal(files.get(secondAvatar), 'avatar2');

  today.onShow();
  assert.equal(today.data.avatarUrl, secondAvatar);
  today.onAvatarError();
  assert.equal(today.data.avatarUrl, '');
  assert.equal(files.has(secondAvatar), false);

  voice.repo.setNickname('   ');
  today.onShow();
  assert.equal(today.data.nickname, '');
});

test('语音校对支持直接珍藏为日记并同步到日记列表', async () => {
  const storage = new Map();
  const voice = createVoicePanel(storage);
  await settle();
  await voice.panel.startRecording();
  voice.panel.stopRecording();
  await settle();
  voice.panel.publishEntry();
  const entries = voice.repo.listEntries();
  assert.equal(entries.length, 1);
  assert.equal(entries[0].isDraft, false);
  assert.equal(entries[0].content, '今天喝了汤。');
  assert.equal(storage.has(reviewKey), false);
  const journal = voice.openPage('journal');
  assert.equal(journal.data.totalEntries, 1);
});

test('新建编辑器非打断提示草稿、编辑已存日记提示未保存改动、日记页阅读态与草稿箱删除', () => {
  const voice = createVoicePanel();
  const draft = voice.repo.saveEntry({ title: '未写完的想法', content: '半句草稿', isDraft: true });
  const saved = voice.repo.saveEntry({ title: '正式日记', content: '完整正文', isDraft: false });
  const journal = voice.openPage('journal');
  assert.equal(journal.data.draftCount, 1);

  journal.openEntry({ currentTarget: { dataset: { id: saved.id } } });
  assert.equal(journal.data.readingEntry.id, saved.id);
  assert.equal(journal.data.readingEntry.content, '完整正文');
  journal.editReadingEntry();
  assert.equal(journal.data.readingEntry, null);
  assert.equal(journal.data.activeSheet, 'editor');
  assert.equal(journal.data.editorId, saved.id);

  const newEditor = voice.openEditor();
  assert.equal(voice.modals.length, 0);
  assert.equal(newEditor.data.resumableDraft.id, draft.id);
  newEditor.resumeDraft();
  assert.equal(newEditor.data.id, draft.id);
  assert.equal(newEditor.data.resumableDraft, null);

  const savedEditor = voice.openEditor(saved.id);
  assert.equal(savedEditor.data.hasUnsavedChanges, false);
  savedEditor.onContent({ detail: { value: '修改后的正文' } });
  assert.equal(savedEditor.data.hasUnsavedChanges, true);
  savedEditor.saveEntry();
  assert.equal(savedEditor.data.hasUnsavedChanges, false);

  const drafts = voice.openPage('drafts');
  assert.equal(drafts.data.drafts.length, 1);
  drafts.removeDraft({ currentTarget: { dataset: { id: draft.id } } });
  assert.equal(drafts.data.drafts.length, 0);
  assert.equal(voice.repo.listEntries(true).find(item => item.id === draft.id).deletedAt !== null, true);
});

test('新建带时间计划保存后直达提醒设置、编辑内可跳转提醒、今日页展示提醒标记及晚间复盘一键带入', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(2026, 11, 8, 9, 0) });
  const diary = createVoicePanel();
  const plans = diary.openPage('plans', { edit: 'new' });
  plans.onTitle({ detail: { value: '下午开会' } });
  plans.onTime({ detail: { value: '15:00' } });
  await plans.saveTask();
  assert.equal(plans.data.editing, false);
  assert.ok(plans.data.reminderSettings);
  const createdId = plans.data.reminderSettings.taskId;
  plans.closeReminderSettings();

  plans.editTask({ currentTarget: { dataset: { id: createdId } } });
  plans.openEditorReminderSettings();
  assert.equal(plans.data.editing, false);
  assert.equal(plans.data.reminderSettings.taskId, createdId);

  const calendarTask = diary.repo.listTasks().find(item => item.id === createdId);
  const adding = plans.addCalendar({ currentTarget: { dataset: { id: createdId } } });
  diary.calendarRequests[0].success();
  await adding;
  const today = diary.openPage('today');
  const row = today.data.planGroups.find(group => group.id === 'today').tasks.find(item => item.id === calendarTask.id);
  assert.match(row.reminderLabel, /日历提醒/);

  diary.repo.saveTask({ title: '明日晨跑', taskDate: '2026-12-09' });
  const review = diary.openPage('evening-review');
  review.writeReview();
  review.onShow();
  review.openTomorrowSelection();
  const firstOption = review.data.tomorrowSelection.options[0];
  review.chooseTomorrowPlans({ detail: { value: [firstOption.id] } });
  review.applySelectedTomorrowPlans();
  assert.equal(review.data.tomorrowSelection, null);
  assert.match(diary.repo.listEntries().find(item => item.id === 'evening-review-2026-12-08').content, /明日晨跑/);
});

test('配置MiMo环境变量时优先使用mimo-v2.5-asr转写并映射错误码', async () => {
  const { invoke, requests, mimoRequests, setMimoResponse } = createBackend({
    MIMO_API_KEY: 'mock-mimo-key',
    MIMO_BASE_URL: 'https://token-plan-cn.xiaomimimo.com/v1/'
  });
  assert.deepEqual(await invoke({ action: 'status' }, false), { ok: true, configured: true });

  const ok = await invoke({ action: 'transcribe', audio: sample }, false);
  assert.deepEqual(ok, { ok: true, text: '今天在公园散步。' });
  assert.equal(requests.length, 0);
  assert.equal(mimoRequests.length, 1);
  assert.equal(mimoRequests[0].url, 'https://token-plan-cn.xiaomimimo.com/v1/chat/completions');
  assert.equal(mimoRequests[0].headers.Authorization, 'Bearer mock-mimo-key');
  assert.equal(mimoRequests[0].body.model, 'mimo-v2.5-asr');
  assert.equal(mimoRequests[0].body.messages[0].content[0].input_audio.data, `data:audio/mpeg;base64,${sample}`);

  setMimoResponse(429, { error: { code: 'rate_limit' } });
  const busy = await invoke({ action: 'transcribe', audio: sample }, false);
  assert.equal(busy.ok, false);
  assert.match(busy.message, /较忙/);

  setMimoResponse(401, { error: { code: 'invalid_api_key' } });
  const authFail = await invoke({ action: 'transcribe', audio: sample }, false);
  assert.equal(authFail.ok, false);
  assert.match(authFail.message, /鉴权失败/);
});
