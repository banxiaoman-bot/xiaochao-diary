const https = require('https');
const cloud = require('wx-server-sdk');
const { asr } = require('tencentcloud-sdk-nodejs-asr');

cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });

const MAX_AUDIO_BYTES = 512 * 1024;
const DEFAULT_MIMO_BASE_URL = 'https://api.xiaomimimo.com/v1';
const DEFAULT_MIMO_MODEL = 'mimo-v2.5-asr';
const MIMO_TIMEOUT_MS = 15000;
const appId = process.env.ALLOWED_APPID?.trim() || '';
const RATE_LIMIT_WINDOW_MS = 60 * 1000;
const RATE_LIMIT_MAX = 8;
const recentCalls = new Map();
const inFlight = new Set();

function credentials(context) {
  const { ASR_SECRET_ID, ASR_SECRET_KEY } = process.env;
  if (ASR_SECRET_ID && ASR_SECRET_KEY) return { secretId: ASR_SECRET_ID, secretKey: ASR_SECRET_KEY };
  const roleId = context?.TENCENTCLOUD_SECRETID || process.env.TENCENTCLOUD_SECRETID;
  const roleKey = context?.TENCENTCLOUD_SECRETKEY || process.env.TENCENTCLOUD_SECRETKEY;
  const token = context?.TENCENTCLOUD_SESSIONTOKEN || process.env.TENCENTCLOUD_SESSIONTOKEN;
  return roleId && roleKey && token ? { secretId: roleId, secretKey: roleKey, token } : null;
}

function mimoConfig() {
  const apiKey = (process.env.MIMO_API_KEY || '').trim();
  if (!apiKey) return null;
  const baseUrl = (process.env.MIMO_BASE_URL || DEFAULT_MIMO_BASE_URL).trim().replace(/\/+$/, '');
  if (!baseUrl.startsWith('https://')) return null;
  const model = (process.env.MIMO_ASR_MODEL || DEFAULT_MIMO_MODEL).trim() || DEFAULT_MIMO_MODEL;
  const language = (process.env.MIMO_ASR_LANGUAGE || 'auto').trim() || 'auto';
  return { provider: 'mimo', apiKey, baseUrl, model, language };
}

function resolveProvider(context) {
  const mimo = mimoConfig();
  if (mimo) return mimo;
  const credential = credentials(context);
  return credential ? { provider: 'tencent', credential } : null;
}

function postJsonHttps(urlString, headers, payload, timeoutMs) {
  return new Promise((resolve, reject) => {
    const url = new URL(urlString);
    const body = JSON.stringify(payload);
    const req = https.request({
      protocol: url.protocol,
      hostname: url.hostname,
      port: url.port || 443,
      path: `${url.pathname}${url.search}`,
      method: 'POST',
      headers: {
        ...headers,
        'Content-Length': Buffer.byteLength(body, 'utf8')
      }
    }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let data = null;
        try {
          data = raw ? JSON.parse(raw) : null;
        } catch {
          data = null;
        }
        resolve({ statusCode: res.statusCode || 500, data });
      });
    });
    req.setTimeout(timeoutMs, () => {
      const error = new Error('Request timeout');
      error.code = 'ETIMEDOUT';
      req.destroy(error);
    });
    req.on('error', reject);
    req.write(body, 'utf8');
    req.end();
  });
}

function extractMimoText(data) {
  const content = data?.choices?.[0]?.message?.content;
  if (typeof content === 'string') return content.trim();
  if (Array.isArray(content)) {
    return content
      .filter(part => typeof part?.text === 'string')
      .map(part => part.text)
      .join('')
      .trim();
  }
  return '';
}

async function transcribeWithMimo(config, audio) {
  const { statusCode, data } = await postJsonHttps(
    `${config.baseUrl}/chat/completions`,
    {
      Authorization: `Bearer ${config.apiKey}`,
      'Content-Type': 'application/json'
    },
    {
      model: config.model,
      messages: [
        {
          role: 'user',
          content: [
            {
              type: 'input_audio',
              input_audio: {
                data: `data:audio/mpeg;base64,${audio}`,
                format: 'mp3'
              }
            }
          ]
        }
      ],
      asr_options: { language: config.language }
    },
    MIMO_TIMEOUT_MS
  );
  if (statusCode < 200 || statusCode >= 300) {
    throw { statusCode, code: data?.error?.code || '' };
  }
  return extractMimoText(data);
}

function audioSize(audio) {
  if (typeof audio !== 'string' || !audio.length || audio.length % 4 !== 0) return 0;
  if (audio.length > Math.ceil(MAX_AUDIO_BYTES / 3) * 4 || !/^[A-Za-z0-9+/]+={0,2}$/.test(audio)) return 0;
  const padding = audio.endsWith('==') ? 2 : audio.endsWith('=') ? 1 : 0;
  return audio.length / 4 * 3 - padding;
}

function failure(message) {
  return { ok: false, message };
}

function takeRateLimitSlot(owner) {
  const now = Date.now();
  const timestamps = (recentCalls.get(owner) || []).filter(time => now - time < RATE_LIMIT_WINDOW_MS);
  if (timestamps.length >= RATE_LIMIT_MAX) {
    recentCalls.set(owner, timestamps);
    return false;
  }
  timestamps.push(now);
  recentCalls.set(owner, timestamps);
  return true;
}

exports.main = async (event, context) => {
  const wxContext = cloud.getWXContext();
  const owner = wxContext.OPENID;
  if (!appId || !owner || wxContext.APPID !== appId) return failure('请在小抄日记内使用语音转写。');
  const provider = resolveProvider(context);
  if (event?.action === 'status') return { ok: true, configured: Boolean(provider) };
  if (event?.action !== 'transcribe') return failure('不支持的语音操作。');

  const { audio } = event;
  const bytes = audioSize(audio);
  if (!bytes || bytes > MAX_AUDIO_BYTES) return failure('录音为空或过长，请重新录制。');
  if (!provider) return failure('语音识别服务尚未配置。');
  if (inFlight.has(owner)) return failure('上一条语音正在转写，请稍候。');
  if (!takeRateLimitSlot(owner)) return failure('语音转写过于频繁，请稍后再试。');

  inFlight.add(owner);
  try {
    let text = '';
    if (provider.provider === 'mimo') {
      text = await transcribeWithMimo(provider, audio);
    } else {
      const client = new asr.v20190614.Client({
        credential: provider.credential,
        region: 'ap-guangzhou',
        profile: { httpProfile: { reqTimeout: 12 } }
      });
      const result = await client.SentenceRecognition({
        EngSerViceType: '16k_zh',
        SourceType: 1,
        VoiceFormat: 'mp3',
        Data: audio,
        DataLen: bytes
      });
      text = result.Result?.trim() || '';
    }
    return text ? { ok: true, text } : failure('没有识别出文字，请靠近麦克风重录。');
  } catch (error) {
    const statusCode = Number(error?.statusCode) || 0;
    const code = error?.code || '';
    if (provider.provider === 'mimo') {
      if (statusCode === 401 || statusCode === 403) return failure('语音识别服务鉴权失败，请检查配置。');
      if (statusCode === 402) return failure('语音识别额度已用完，请稍后再试。');
      if (statusCode === 429) return failure('语音识别当前较忙，请稍后再试。');
    }
    if (code === 'FailedOperation.UserNotRegistered') return failure('腾讯云语音识别服务尚未开通。');
    if (code === 'FailedOperation.UserHasNoFreeAmount' || code === 'FailedOperation.UserHasNoAmount') {
      return failure('语音识别额度已用完，请稍后再试。');
    }
    if (/AuthFailure|UnauthorizedOperation/.test(code)) return failure('云函数暂未获得语音识别权限。');
    console.error('ASR transcribe failed', { provider: provider.provider, statusCode, code });
    return failure('语音转写未完成，可以重新转写。');
  } finally {
    inFlight.delete(owner);
  }
};
