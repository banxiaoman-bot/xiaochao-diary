import { cloudClient } from './cloud';

export const MAX_RECORDING_SECONDS = 60;
const MAX_AUDIO_BYTES = 512 * 1024;

interface RecordingHandlers {
  started(): void;
  stopped(result: WechatMiniprogram.OnStopListenerResult): void;
  failed(message: string): void;
}

interface Recording {
  handlers: RecordingHandlers;
  cancelled: boolean;
}

let manager: WechatMiniprogram.RecorderManager | undefined;
let active: Recording | undefined;

export function releaseRecording(path: string): void {
  if (!path) return;
  wx.getFileSystemManager().unlink({ filePath: path, fail: () => {} });
}

function getRecorder(): WechatMiniprogram.RecorderManager {
  if (manager) return manager;
  const recorder = wx.getRecorderManager();
  recorder.onStart(() => {
    if (active?.cancelled) recorder.stop();
    else active?.handlers.started();
  });
  recorder.onStop(result => {
    const finished = active;
    active = undefined;
    if (!finished || finished.cancelled) releaseRecording(result.tempFilePath);
    else finished.handlers.stopped(result);
  });
  recorder.onError(() => {
    const failed = active;
    active = undefined;
    if (failed && !failed.cancelled) failed.handlers.failed('录音未完成，请检查麦克风后重试。');
  });
  recorder.onInterruptionBegin(() => { if (active) recorder.stop(); });
  manager = recorder;
  return recorder;
}

export function recordVoice(handlers: RecordingHandlers) {
  if (active) throw new Error('上一段录音正在结束，请稍后重试。');
  const recorder = getRecorder();
  const recording = { handlers, cancelled: false };
  active = recording;
  try {
    recorder.start({
      duration: MAX_RECORDING_SECONDS * 1000,
      sampleRate: 16000,
      numberOfChannels: 1,
      encodeBitRate: 48000,
      format: 'mp3'
    });
  } catch {
    active = undefined;
    throw new Error('无法开始录音，请在手机微信中重试。');
  }
  return {
    stop() { if (active === recording) recorder.stop(); },
    cancel() {
      if (active !== recording) return;
      recording.cancelled = true;
      recorder.stop();
    }
  };
}

export async function voiceServiceConfigured(): Promise<boolean> {
  const { result } = await cloudClient().callFunction({ name: 'diaryVoice', data: { action: 'status' } });
  return typeof result === 'object' && result?.ok === true && result.configured === true;
}

export async function transcribeRecording(filePath: string, fileSize: number, stillOpen: () => boolean): Promise<string> {
  if (!filePath || !fileSize || fileSize > MAX_AUDIO_BYTES) throw new Error('录音为空或过长，请重新录制。');
  const audio = await new Promise<string>((resolve, reject) => {
    wx.getFileSystemManager().readFile({
      filePath,
      encoding: 'base64',
      success: result => typeof result.data === 'string' && result.data
        ? resolve(result.data) : reject(new Error('录音无法读取，请重新录制。')),
      fail: () => reject(new Error('录音无法读取，请重新录制。'))
    });
  });
  if (!stillOpen()) throw new Error('语音面板已关闭。');
  const { result } = await cloudClient().callFunction({
    name: 'diaryVoice',
    data: { action: 'transcribe', audio }
  }).catch(() => { throw new Error('暂时无法连接转写服务，可以重试。'); });
  if (typeof result === 'object' && result?.ok === true && typeof result.text === 'string' && result.text.trim()) {
    return result.text.trim();
  }
  throw new Error(typeof result === 'object' && typeof result?.message === 'string'
    ? result.message : '语音转写未完成，可以重新转写。');
}
