import { repository } from '../../services/repository';
import { MAX_RECORDING_SECONDS, recordVoice, releaseRecording, transcribeRecording, voiceServiceConfigured } from '../../services/voice';
import { createId } from '../../utils/domain';

type Mode = 'ready' | 'authorizing' | 'recording' | 'stopping' | 'transcribing' | 'review' | 'failed';

interface VoiceReview {
  id: string;
  text: string;
  manualTitle?: string;
}

interface Session {
  revision: number;
  recording?: ReturnType<typeof recordVoice>;
  timer?: ReturnType<typeof setInterval>;
  file?: { path: string; size: number };
  reviewLoaded: boolean;
  review?: VoiceReview;
  reviewDirty?: boolean;
}

const REVIEW_KEY = 'xiaochao.voice-review.v1';
const REVIEW_WRITE_ERROR = '本机暂存失败，请检查存储空间后重试。';
const AUTO_TITLE_LENGTH = 18;
const sessions = new WeakMap<object, Session>();
const formatTime = (seconds: number) => `${String(Math.floor(seconds / 60)).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`;

function makeTitle(text: string): string {
  for (const clause of text.split(/[，,。！？!?；;\r\n]+|\.(?=\s|$)/)) {
    const words = clause.replace(/^[\s“”‘’"'「」…—]+|[\s“”‘’"'「」…—]+$/g, '').replace(/\s+/g, ' ');
    if (words) return Array.from(words).slice(0, AUTO_TITLE_LENGTH).join('').trimEnd();
  }
  return '语音日记';
}

function reviewFields(review: VoiceReview) {
  const automaticTitle = makeTitle(review.text);
  return {
    text: review.text,
    title: review.manualTitle ?? automaticTitle,
    automaticTitle,
    hasManualTitle: review.manualTitle !== undefined
  };
}

function readReview(): VoiceReview | undefined {
  const stored: unknown = wx.getStorageSync(REVIEW_KEY);
  if (stored && typeof stored === 'object' && 'id' in stored && 'text' in stored &&
      typeof stored.id === 'string' && stored.id && typeof stored.text === 'string') {
    const review: VoiceReview = { id: stored.id, text: stored.text };
    if ('manualTitle' in stored && typeof stored.manualTitle === 'string') review.manualTitle = stored.manualTitle;
    return review;
  }
}

function flushReview(session: Session): boolean {
  if (!session.review || !session.reviewDirty) return true;
  try {
    wx.setStorageSync(REVIEW_KEY, session.review);
    session.reviewDirty = false;
    return true;
  } catch {
    return false;
  }
}

function saveReview(session: Session, review: VoiceReview): string {
  session.review = review;
  session.reviewDirty = true;
  return flushReview(session) ? '' : REVIEW_WRITE_ERROR;
}

function clearReview(id: string): void {
  try {
    if (readReview()?.id === id) wx.removeStorageSync(REVIEW_KEY);
  } catch {
    // If cleanup is interrupted, the saved entry ID still identifies this review as finished.
  }
}

function stopClock(session: Session): void {
  if (session.timer !== undefined) clearInterval(session.timer);
  session.timer = undefined;
}

function resetSession(session: Session): void {
  session.revision += 1;
  stopClock(session);
  session.recording?.cancel();
  session.recording = undefined;
  if (session.file) releaseRecording(session.file.path);
  session.file = undefined;
}

Component({
  options: { styleIsolation: 'apply-shared' },
  data: {
    mode: 'ready' as Mode, text: '', elapsed: '00:00', limit: formatTime(MAX_RECORDING_SECONDS),
    maxSeconds: MAX_RECORDING_SECONDS, message: '', needsMic: false, canRetry: false, saving: false,
    serviceReady: false, checkingService: true, serviceMessage: '', resumedReview: false, continuing: false,
    title: '', automaticTitle: '', hasManualTitle: false, reviewingPlans: false, planReviewId: ''
  },
  lifetimes: {
    attached() {
      sessions.set(this, { revision: 0, reviewLoaded: false });
      void this.preparePanel();
    },
    detached() {
      const session = sessions.get(this);
      if (session) {
        flushReview(session);
        resetSession(session);
      }
      sessions.delete(this);
    }
  },
  pageLifetimes: {
    hide() {
      const session = sessions.get(this);
      if (session && flushReview(session) && this.data.message === REVIEW_WRITE_ERROR) {
        this.setData({ message: '' });
      }
      const { mode, continuing, checkingService } = this.data;
      const recording = mode === 'recording' || mode === 'stopping';
      if (continuing && (recording || checkingService)) {
        this.returnToReview();
      } else if (recording) {
        this.resetView();
        this.setData({ message: '录音已结束，请返回后重新录制。' });
      }
    }
  },
  methods: {
    stopScroll() {},
    async preparePanel() {
      const session = sessions.get(this);
      if (!session) return;
      if (!session.reviewLoaded) {
        try {
          const review = readReview();
          if (review && !repository.listEntries(true).some(entry => entry.id === review.id)) {
            session.review = review;
            session.reviewLoaded = true;
            this.setData({ ...reviewFields(review), mode: 'review', resumedReview: true, checkingService: false, serviceMessage: '' });
            return;
          }
          if (review) clearReview(review.id);
          session.reviewLoaded = true;
        } catch {
          this.setData({ checkingService: false, serviceMessage: '暂时无法读取本机校对内容，请重试。' });
          return;
        }
      }
      const revision = session.revision;
      this.setData({ checkingService: true, serviceMessage: '' });
      let serviceReady = false;
      let serviceMessage = '语音识别服务尚未配置。';
      try {
        serviceReady = await voiceServiceConfigured();
      } catch {
        serviceMessage = '暂时无法连接语音识别服务。';
      }
      if (sessions.get(this) === session && session.revision === revision) {
        this.setData({ serviceReady, checkingService: false, serviceMessage: serviceReady ? '' : serviceMessage });
      }
    },
    resetView() {
      const session = sessions.get(this);
      if (session) resetSession(session);
      this.setData({ mode: 'ready', text: '', elapsed: '00:00', message: '', needsMic: false, canRetry: false });
    },
    close() {
      if (this.data.reviewingPlans) {
        this.closePlans();
        return;
      }
      const session = sessions.get(this);
      if (session && !flushReview(session)) {
        this.setData({ message: REVIEW_WRITE_ERROR });
        return;
      }
      this.resetView();
      this.triggerEvent('close');
    },
    openPlans() {
      const review = sessions.get(this)?.review;
      if (this.data.mode !== 'review' || this.data.saving || !review?.text.trim()) return;
      this.setData({ reviewingPlans: true, planReviewId: review.id });
    },
    closePlans() {
      this.setData({ reviewingPlans: false });
    },
    async continueRecording() {
      const session = sessions.get(this);
      if (!session?.review || this.data.mode !== 'review' || this.data.saving) return;
      if (!flushReview(session)) {
        this.setData({ message: REVIEW_WRITE_ERROR });
        return;
      }

      this.resetView();
      this.setData({ continuing: true });
      const revision = session.revision;
      if (!this.data.serviceReady) await this.preparePanel();
      if (sessions.get(this) === session && session.revision === revision) {
        await this.startRecording();
      }
    },
    returnToReview() {
      const session = sessions.get(this);
      if (!session?.review || !this.data.continuing) return;
      this.resetView();
      this.setData({
        ...reviewFields(session.review), mode: 'review', continuing: false, checkingService: false,
        serviceMessage: '', message: flushReview(session) ? '' : REVIEW_WRITE_ERROR
      });
    },
    rerecord() {
      const begin = () => {
        this.resetView();
        if (!this.data.serviceReady) void this.preparePanel();
      };
      if (!this.data.text.trim()) return begin();
      wx.showModal({
        title: '重新录音？',
        content: '新录音转写成功后，会替换本机暂存的校对内容。',
        confirmText: '重录',
        cancelText: '继续校对',
        success: result => { if (result.confirm) begin(); }
      });
    },
    async startRecording() {
      const session = sessions.get(this);
      if (!session || !this.data.serviceReady || (this.data.mode !== 'ready' && this.data.mode !== 'failed')) return;
      this.resetView();
      const revision = session.revision;
      const current = () => sessions.get(this) === session && session.revision === revision;
      this.setData({ mode: 'authorizing' });

      try {
        await wx.authorize({ scope: 'scope.record' });
      } catch (error) {
        const detail = error as { errno?: number; errMsg?: string } | undefined;
        const privacyRejected = detail?.errno === 104 || /privacy/i.test(detail?.errMsg || '');
        if (current()) {
          this.setData({
            mode: 'failed',
            needsMic: !privacyRejected,
            message: privacyRejected ? '请先同意隐私保护指引后再使用语音记录。' : '请允许使用麦克风后再录音。'
          });
        }
        return;
      }
      if (!current()) return;

      try {
        session.recording = recordVoice({
          started: () => {
            if (!current()) return;
            const startedAt = Date.now();
            this.setData({ mode: 'recording', elapsed: '00:00' });
            session.timer = setInterval(() => {
              const seconds = Math.min(MAX_RECORDING_SECONDS, Math.floor((Date.now() - startedAt) / 1000));
              this.setData({ elapsed: formatTime(seconds) });
            }, 1000);
          },
          stopped: result => {
            stopClock(session);
            session.recording = undefined;
            if (!current()) { releaseRecording(result.tempFilePath); return; }
            if (!result.duration || !result.fileSize) {
              releaseRecording(result.tempFilePath);
              this.setData({ mode: 'failed', message: '没有录到声音，请重新录制。' });
              return;
            }
            session.file = { path: result.tempFilePath, size: result.fileSize };
            void this.runTranscription();
          },
          failed: message => {
            stopClock(session);
            session.recording = undefined;
            if (current()) this.setData({ mode: 'failed', message });
          }
        });
      } catch (error) {
        if (current()) this.setData({ mode: 'failed', message: error instanceof Error ? error.message : '无法开始录音。' });
      }
    },
    stopRecording() {
      if (this.data.mode !== 'recording') return;
      this.setData({ mode: 'stopping' });
      sessions.get(this)?.recording?.stop();
    },
    openMicSettings() {
      wx.openSetting({
        success: result => {
          if (sessions.has(this) && result.authSetting['scope.record']) this.resetView();
        }
      });
    },
    async runTranscription() {
      const session = sessions.get(this);
      const file = session?.file;
      if (!session || !file || this.data.mode === 'transcribing') return;
      const revision = ++session.revision;
      const current = () => sessions.get(this) === session && session.revision === revision;
      this.setData({ mode: 'transcribing', message: '', canRetry: false });
      try {
        const text = await transcribeRecording(file.path, file.size, current);
        if (!current()) return;
        releaseRecording(file.path);
        session.file = undefined;
        const previous = session.review;
        const continuing = this.data.continuing;
        const review = continuing && previous
          ? { ...previous, text: previous.text ? `${previous.text}\n\n${text}` : text }
          : { id: previous?.id ?? createId('voice-entry'), text };
        const message = saveReview(session, review);
        this.setData({ ...reviewFields(review), mode: 'review', message, resumedReview: false, continuing: false });
        if (continuing && !message) wx.showToast({ title: '已追加一段', icon: 'none' });
      } catch (error) {
        if (current()) this.setData({
          mode: 'failed', canRetry: true,
          message: error instanceof Error ? error.message : '转写未完成，可以重新转写。'
        });
      }
    },
    editText(event: WechatMiniprogram.TextareaInput) {
      this.updateReview({ text: event.detail.value });
    },
    editTitle(event: WechatMiniprogram.Input) {
      this.updateReview({ manualTitle: event.detail.value });
    },
    useAutomaticTitle() {
      this.updateReview({ manualTitle: undefined });
    },
    updateReview(changes: Partial<Pick<VoiceReview, 'text' | 'manualTitle'>>) {
      const session = sessions.get(this);
      if (!session?.review || this.data.mode !== 'review' || this.data.saving) return;
      const review = { ...session.review, ...changes };
      this.setData({ ...reviewFields(review), message: saveReview(session, review) });
    },
    saveDraft() {
      this.persistEntry(true);
    },
    publishEntry() {
      this.persistEntry(false);
    },
    persistEntry(isDraft: boolean) {
      const session = sessions.get(this);
      const review = session?.review;
      const content = review?.text.trim();
      if (!session || !review || !content || this.data.mode !== 'review' || this.data.saving || this.data.reviewingPlans) return;
      const title = review.manualTitle?.trim() || makeTitle(content);
      this.setData({ saving: true });
      try {
        repository.saveEntry({ id: review.id, title, content, isDraft, visibility: 'private' });
      } catch {
        this.setData({ saving: false, message: isDraft ? '草稿未保存，请重试。' : '日记未保存，请重试。' });
        return;
      }
      session.review = undefined;
      clearReview(review.id);
      this.triggerEvent('close');
      wx.showToast({ title: isDraft ? '已存到草稿箱' : '这一刻已好好收藏', icon: isDraft ? 'success' : 'none' });
    }
  }
});
