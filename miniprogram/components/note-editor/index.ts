import { ENTRY_TEMPLATES } from '../../data/templates';
import {
  clearPendingDiaryCard, diaryShareCard, diaryShareStatus, pendingDiaryCard, prepareDiaryCard, publishDiaryCard,
  reserveDiaryCard, revokeDiaryShare, savePendingDiaryCard
} from '../../services/diary-share';
import type { DiaryCardPlan, DiaryShare, PendingDiaryCard } from '../../services/diary-share';
import { discardPhoto, keepPhoto } from '../../services/photos';
import { repository } from '../../services/repository';
import { encodeSharePhotos } from '../../services/share-photos';
import type { Attachment, Entry } from '../../types/models';
import { applyTemplate, createId } from '../../utils/domain';

const draftTimers = new WeakMap<object, ReturnType<typeof setTimeout>>();
const visibleEditors = new WeakSet<object>();
const sessionAddedPhotos = new WeakMap<object, Set<string>>();
const initialPhotos = new WeakMap<object, string[]>();
const cardUploads = new Map<string, Promise<DiaryShare>>();

function savedEntry(id: string): Entry | undefined {
  return repository.listEntries().find(entry => entry.id === id && !entry.isDraft);
}

Component({
  options: { styleIsolation: 'apply-shared' },
  properties: {
    entryId: { type: String, value: '' },
    fullPage: { type: Boolean, value: false }
  },
  data: {
    id: '', title: '', content: '', mood: '😊', attachments: [] as Attachment[], editingSaved: false,
    deleting: false, preparingShare: false, sharing: false, shareHint: '', sharePlan: null as DiaryCardPlan | null,
    resumableDraft: null as { id: string; title: string } | null,
    hasUnsavedChanges: false,
    draftHint: '输入后自动保存草稿，仅自己可见',
    moods: [
      { value: '😊', label: '开心' },
      { value: '🥰', label: '幸福' },
      { value: '🌱', label: '期待' },
      { value: '🥱', label: '疲惫' },
      { value: '🌧️', label: '低落' }
    ]
  },
  lifetimes: {
    attached() {
      visibleEditors.add(this);
      sessionAddedPhotos.set(this, new Set());
      initialPhotos.set(this, []);
      const entries = repository.listEntries();
      if (this.properties.entryId) {
        const entry = entries.find(item => item.id === this.properties.entryId);
        if (entry) {
          this.loadEntry(entry);
        } else {
          wx.showToast({ title: '这篇日记已不可用', icon: 'none' });
          this.triggerEvent('close');
        }
        return;
      }
      const drafts = entries.filter(entry => entry.isDraft);
      if (drafts.length) {
        this.setData({
          resumableDraft: {
            id: drafts[0].id,
            title: drafts[0].title?.trim() || '未命名的草稿'
          }
        });
      }
    },
    detached() {
      visibleEditors.delete(this);
      if (draftTimers.has(this)) this.saveDraft(false);
      const added = [...(sessionAddedPhotos.get(this) ?? [])];
      sessionAddedPhotos.delete(this);
      initialPhotos.delete(this);
      if (added.length) repository.discardUnusedEntryPhotos(added);
    }
  },
  pageLifetimes: {
    show() { if (this.data.editingSaved) void this.prepareSavedShare(); }
  },
  methods: {
    stopScroll() {},
    close() {
      this.flushDraft();
      this.triggerEvent('close');
    },
    loadEntry(entry: Entry) {
      initialPhotos.set(this, entry.attachments.map(item => item.filePath));
      this.setData({
        id: entry.id, title: entry.title, content: entry.content, mood: entry.mood,
        attachments: entry.attachments, editingSaved: !entry.isDraft,
        resumableDraft: null, hasUnsavedChanges: false, draftHint: '已恢复草稿'
      });
      if (!entry.isDraft) void this.prepareSavedShare();
    },
    resumeDraft() {
      const draftId = this.data.resumableDraft?.id;
      if (!draftId) return;
      const draft = repository.listEntries().find(item => item.id === draftId && item.isDraft);
      if (draft) {
        this.loadEntry(draft);
      } else {
        this.setData({ resumableDraft: null });
        wx.showToast({ title: '这篇草稿已不可用', icon: 'none' });
      }
    },
    dismissDraftBanner() {
      this.setData({ resumableDraft: null });
    },
    syncUnsavedState() {
      if (!this.data.editingSaved || !this.data.id) return;
      const saved = savedEntry(this.data.id);
      if (!saved) return;
      const changed =
        this.data.title !== saved.title ||
        this.data.content !== saved.content ||
        this.data.mood !== saved.mood ||
        this.data.attachments.map(item => item.id).join(',') !== saved.attachments.map(item => item.id).join(',');
      if (changed !== this.data.hasUnsavedChanges) this.setData({ hasUnsavedChanges: changed });
    },
    onTitle(event: WechatMiniprogram.CustomEvent<{ value: string }>) {
      this.setData({ title: event.detail.value, ...(this.data.resumableDraft ? { resumableDraft: null } : {}) });
      this.queueDraft();
      this.syncUnsavedState();
    },
    onContent(event: WechatMiniprogram.CustomEvent<{ value: string }>) {
      this.setData({ content: event.detail.value, ...(this.data.resumableDraft ? { resumableDraft: null } : {}) });
      this.queueDraft();
      this.syncUnsavedState();
    },
    clearDraftTimer() {
      const timer = draftTimers.get(this);
      if (timer !== undefined) clearTimeout(timer);
      draftTimers.delete(this);
    },
    queueDraft() {
      if (this.data.editingSaved) return;
      this.clearDraftTimer();
      draftTimers.set(this, setTimeout(() => this.saveDraft(), 500));
    },
    flushDraft() {
      if (draftTimers.has(this)) this.saveDraft();
    },
    entryInput() {
      const { id, title, content, mood, attachments } = this.data;
      return {
        id: id || undefined, title, content, mood, attachments,
        visibility: 'private' as const, sharedWith: []
      };
    },
    saveDraft(updateView = true) {
      this.clearDraftTimer();
      const input = this.entryInput();
      if (this.data.editingSaved || (!input.title.trim() && !input.content.trim() && !input.attachments.length && !input.id)) return false;
      const entry = repository.saveEntry({ ...input, isDraft: true });
      if (updateView) this.setData({ id: entry.id, draftHint: '已自动保存草稿，仅自己可见' });
      return true;
    },
    saveDraftManually() {
      const saved = this.saveDraft();
      wx.showToast({ title: saved ? '草稿已保存' : '先写下一点内容吧', icon: 'none' });
    },
    chooseTemplate() {
      wx.showActionSheet({
        itemList: ENTRY_TEMPLATES.map(template => template.name),
        success: result => {
          this.setData({
            content: applyTemplate(this.data.content, ENTRY_TEMPLATES[result.tapIndex]),
            ...(this.data.resumableDraft ? { resumableDraft: null } : {})
          });
          this.saveDraft();
          this.syncUnsavedState();
        }
      });
    },
    selectMood(event: WechatMiniprogram.CustomEvent<{ mood: string }>) {
      this.setData({ mood: event.currentTarget.dataset.mood });
      this.saveDraft();
      this.syncUnsavedState();
    },
    async prepareSavedShare() {
      const { id, editingSaved, preparingShare, sharing } = this.data;
      if (!editingSaved || preparingShare || sharing) return;
      this.setData({ preparingShare: true });
      try {
        const plan = await prepareDiaryCard(id);
        const entry = savedEntry(id);
        if (!entry || !visibleEditors.has(this) || this.data.id !== id) return;
        const queued = pendingDiaryCard(id);
        const resumable = queued && queued.entryVersion === entry.version &&
          (plan.pending ? plan.link?.token === queued.link.token : plan.share.revision === queued.revision);
        if (plan.share.active) {
          clearPendingDiaryCard(id);
          repository.setDiaryShareState(id, 'active');
        } else if (resumable && queued) {
          this.setData({ sharePlan: { ...plan, link: queued.link }, shareHint: '' });
          void this.finishQueuedCard(entry, queued);
          return;
        } else if (plan.pending) {
          repository.setDiaryShareState(id, 'pending');
        } else if (entry.textShareState) {
          clearPendingDiaryCard(id);
          repository.setDiaryShareState(id, undefined);
        }
        const shareHint = plan.pending ? '卡片正在准备，可以转发或在日记列表撤回' : !plan.link ? '请先在日记列表撤回旧卡片' : '';
        this.setData({ sharePlan: plan, shareHint });
      } catch {
        if (visibleEditors.has(this)) this.setData({ sharePlan: null, shareHint: '分享暂时不可用，请点「分享日记」重试' });
      } finally {
        if (visibleEditors.has(this)) this.setData({ preparingShare: false });
      }
    },
    retrySharePreparation() {
      if (!this.data.sharePlan?.link && !this.data.deleting) void this.prepareSavedShare();
    },
    getDiaryShareCard() {
      const { sharePlan, id, deleting } = this.data;
      if (!sharePlan?.link || deleting) return diaryShareCard();
      const { link, share, pending: preparingCard } = sharePlan;
      if (share.active) return diaryShareCard(link, share.audience === 'card' ? share.title : undefined);
      try {
        if (preparingCard || this.data.sharing) {
          const queued = pendingDiaryCard(id);
          const entry = savedEntry(id);
          const sameVersion = entry && queued?.link.token === link.token && queued.entryVersion === entry.version;
          const title = sameVersion ? entry.title : undefined;
          return diaryShareCard(link, title);
        }
        if (!repository.setDiaryShareState(id, 'pending')) return diaryShareCard();
        const entry = savedEntry(id);
        if (!entry) return diaryShareCard();
        const pending = { link, revision: share.revision, entryVersion: entry.version };
        savePendingDiaryCard(id, pending);
        void this.finishQueuedCard(entry, pending);
        return diaryShareCard(link, entry.title);
      } catch {
        wx.showToast({ title: '无法准备日记卡片，请重试', icon: 'none' });
        return diaryShareCard();
      }
    },
    async finishQueuedCard(entry: Entry, pending: PendingDiaryCard) {
      const { token } = pending.link;
      this.setData({ sharing: true, shareHint: '正在准备卡片…' });
      try {
        let upload = cardUploads.get(token);
        if (!upload) {
          upload = this.uploadDiaryCard(entry, pending).finally(() => cardUploads.delete(token));
          cardUploads.set(token, upload);
        }
        const share = await upload;
        if (pendingDiaryCard(entry.id)?.link.token !== token) return;
        repository.setDiaryShareState(entry.id, 'active');
        clearPendingDiaryCard(entry.id);
        if (visibleEditors.has(this)) this.setData({ sharePlan: { share, link: pending.link }, shareHint: '' });
      } catch {
        if (visibleEditors.has(this)) {
          const plan = this.data.sharePlan;
          this.setData({ sharePlan: plan ? { ...plan, pending: false } : null, shareHint: '卡片准备中断，点分享可继续' });
        }
      } finally {
        if (visibleEditors.has(this)) this.setData({ sharing: false });
      }
    },
    async uploadDiaryCard(entry: Entry, pending: PendingDiaryCard): Promise<DiaryShare> {
      const reserved = await reserveDiaryCard(entry.id, pending);
      if (reserved.active) return reserved;
      let photos: string[] = [];
      if (entry.attachments.length) {
        const canvas = await new Promise<WechatMiniprogram.Canvas>((resolve, reject) => {
          this.createSelectorQuery().select('#editor-share-canvas').node(result => {
            const node = result?.node as WechatMiniprogram.Canvas | undefined;
            if (typeof node?.createImage === 'function') resolve(node);
            else reject(new Error('暂时无法处理分享照片。'));
          }).exec();
        });
        photos = await encodeSharePhotos(canvas, entry.attachments.map(photo => photo.filePath));
      }
      return publishDiaryCard(entry, reserved.revision, photos, pending.link.token);
    },
    chooseImages() {
      const count = 9 - this.data.attachments.length;
      if (!count) return;
      wx.chooseMedia({
        count,
        mediaType: ['image'],
        sizeType: ['compressed'],
        success: result => {
          const images: Attachment[] = [];
          try {
            for (const file of result.tempFiles) {
              images.push({
                id: createId('image'), filePath: keepPhoto(file.tempFilePath),
                width: file.width, height: file.height, createdAt: Date.now()
              });
            }
          } catch {
            images.forEach(image => discardPhoto(image.filePath));
            wx.showToast({ title: '图片保存失败，请重试', icon: 'none' });
            return;
          }
          const added = sessionAddedPhotos.get(this);
          images.forEach(image => added?.add(image.filePath));
          this.setData({
            attachments: [...this.data.attachments, ...images].slice(0, 9),
            ...(this.data.resumableDraft ? { resumableDraft: null } : {})
          });
          this.saveDraft();
          this.syncUnsavedState();
        },
        fail: error => {
          const detail = error as { errno?: number; errMsg?: string };
          if (detail.errno === 104 || /privacy/i.test(detail.errMsg || '')) {
            wx.showToast({ title: '请先同意隐私保护指引后再选择图片', icon: 'none' });
          } else if (!/cancel/i.test(detail.errMsg || '')) {
            wx.showToast({ title: '暂时无法选图，可以继续写日记', icon: 'none' });
          }
        }
      });
    },
    previewImage(event: WechatMiniprogram.CustomEvent<{ path: string }>) {
      wx.previewImage({ current: event.currentTarget.dataset.path, urls: this.data.attachments.map(item => item.filePath) });
    },
    removeImage(event: WechatMiniprogram.CustomEvent<{ id: string }>) {
      const targetId = event.currentTarget.dataset.id;
      const removedPath = this.data.attachments.find(item => item.id === targetId)?.filePath;
      this.setData({ attachments: this.data.attachments.filter(item => item.id !== targetId) });
      this.saveDraft();
      this.syncUnsavedState();
      if (!this.data.editingSaved && removedPath) repository.discardUnusedEntryPhotos([removedPath]);
    },
    moveImage(event: WechatMiniprogram.CustomEvent<{ index: number; direction: number }>) {
      const index = Number(event.currentTarget.dataset.index);
      const target = index + Number(event.currentTarget.dataset.direction);
      const attachments = [...this.data.attachments];
      if (target < 0 || target >= attachments.length) return;
      [attachments[index], attachments[target]] = [attachments[target], attachments[index]];
      this.setData({ attachments });
      this.saveDraft();
      this.syncUnsavedState();
    },
    saveEntry() {
      const input = this.entryInput();
      if (!input.content.trim()) {
        wx.showToast({ title: '先写下一点内容吧', icon: 'none' });
        return;
      }
      if (this.data.deleting) return;
      const { editingSaved } = this.data;
      this.clearDraftTimer();
      repository.saveEntry({ ...input, isDraft: false });
      this.setData({ hasUnsavedChanges: false });
      const candidates = [...(initialPhotos.get(this) ?? []), ...(sessionAddedPhotos.get(this) ?? [])];
      sessionAddedPhotos.get(this)?.clear();
      initialPhotos.set(this, input.attachments.map(item => item.filePath));
      if (candidates.length) repository.discardUnusedEntryPhotos(candidates);
      this.triggerEvent('close');
      wx.showToast({ title: editingSaved ? '修改已保存' : '这一刻已好好收藏', icon: 'none' });
    },
    deleteEntry() {
      if (this.data.deleting) return;
      const entry = repository.listEntries().find(item => item.id === this.data.id);
      if (!entry) return;
      wx.showModal({
        title: '移到回收站？',
        content: entry.textShareState ? '将撤回日记分享并移到回收站，30 天内可以恢复原日记。' : '30 天内可以恢复原日记。',
        confirmText: '移到回收站',
        success: async result => {
          if (!result.confirm || this.data.deleting) return;
          this.setData({ deleting: true });
          try {
            if (entry.textShareState) {
              const share = await diaryShareStatus(entry.id);
              await revokeDiaryShare(entry.id, share.revision);
            }
            this.clearDraftTimer();
            repository.removeEntry(entry.id);
            if (visibleEditors.has(this)) this.triggerEvent('close');
          } catch {
            if (visibleEditors.has(this)) wx.showToast({ title: '暂时无法移到回收站，请重试', icon: 'none' });
          } finally {
            if (visibleEditors.has(this)) this.setData({ deleting: false });
          }
        }
      });
    }
  }
});
