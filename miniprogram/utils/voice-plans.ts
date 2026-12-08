import { localDate } from './domain';

export interface VoicePlan {
  title: string;
  taskDate: string;
  time: string;
  timePeriod: string;
  source: string;
}

const DAYS: Record<string, number> = { 今天: 0, 今日: 0, 明天: 1, 明日: 1, 后天: 2, 大后天: 3 };
const DIGITS = '零一二三四五六七八九';
const NUMBER = '[0-9零〇一二两三四五六七八九十]{1,3}';
const MONTH_DAY = new RegExp(`^(?:(\\d{4})年\\s*)?(${NUMBER})月\\s*(${NUMBER})[日号]`);
const CLOCK = new RegExp(`^(${NUMBER})\\s*(?:点|时)(?:钟)?\\s*(?:(半|[一二三]刻)|(${NUMBER})\\s*分?)?`);
const PERIOD = /^(凌晨|早晨|早上|上午|中午|午后|下午|傍晚|晚上|夜里)/;
const INTRO = /^(?:(?:嗯+|呃+|额+|然后|另外|接着|还有|我们|我|提醒我?|记得|别忘了|计划|打算|准备|需要|得|要|请)[\s:：]*)+/;
const INTENT = /^(?:(?:记得|别忘了|提醒我?|需要|打算|计划|我们|我|还要|要|得|请)[\s:：]*)+/;
const PAUSE = /^(?:嗯+|呃+|额+|那个|就是|去|到)$/;
const PAST_OR_NEGATIVE = /^(?:已经|刚才|刚刚|不要|不用|不必|不再|别去|取消|没(?:有|去|做|打算|必要)|不(?:准备|打算|想|去|用|能|会|做|交|发|买|参加))|(?:发|送|交|买|吃|喝|去|来|回|写|做|看|读|听|交付|提交|提交过|完成|打完|开完|收|取|洗|跑|报名|参加|打|开|领|付|到了?|办)(?:了|过)/;
const ACTION = /^(?:去|到|出门|回家|回访|开会|上课|听课|上班|值班|看诊|就医|体检|复诊|取|拿|领|买|购物|发(?!现|生)|发送|交|提交|签|写|整理|打印|复印|改|审|查|检查|确认|预约|预订|订|换|修|收|打(?:个|一通)?电话|打卡|打(?:羽毛|乒乓|篮|排|网)?球|踢足球|回(?:个)?电话|接|送|付|还款|归还|缴|洗|吃|喝|做|准备|读|看|听|跑步|散步|锻炼|运动|健身|报名|参加|面试|复习|学习|打扫|清理|上线|发布|交接)/;
const WITH_ACTION = /^(?:给|把|和|跟|陪|帮|找|约).+(?:发|送|交|打|开会|参加|见|吃|取|买|回|确认|聊|沟通|讨论|检查|办理|复诊|报到)/;

function spokenNumber(value: string): number {
  if (/^\d+$/.test(value)) return Number(value);
  const digits = value.replace(/两/g, '二').replace(/〇/g, '零');
  const ten = digits.indexOf('十');
  if (ten >= 0) {
    const tens = ten ? DIGITS.indexOf(digits[0]) : 1;
    const ones = digits[ten + 1] ? DIGITS.indexOf(digits[ten + 1]) : 0;
    return tens * 10 + ones;
  }
  return Number(Array.from(digits, digit => DIGITS.indexOf(digit)).join(''));
}

function offsetDate(now: Date, days: number): string {
  const date = new Date(now);
  date.setDate(date.getDate() + days);
  return localDate(date);
}

function calendarDate(year: number, month: number, day: number): string {
  const date = new Date(year, month - 1, day, 12);
  return date.getFullYear() === year && date.getMonth() + 1 === month && date.getDate() === day ? localDate(date) : '';
}

function readDate(text: string, now: Date) {
  const relative = /^(今天|今日|明天|明日|后天|大后天)/.exec(text);
  if (relative) return { part: relative[0], date: offsetDate(now, DAYS[relative[0]]) };

  const week = /^(本|这|下)?(?:星期|周|礼拜)([一二三四五六日天1-7])/.exec(text);
  if (week) {
    const day = /^[日天]$/.test(week[2]) ? 7 : spokenNumber(week[2]);
    const distance = day - (now.getDay() || 7);
    const days = week[1] === '下' || (!week[1] && distance < 0) ? distance + 7 : distance;
    return { part: week[0], date: offsetDate(now, days) };
  }

  const numericDate = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?!\d)/.exec(text);
  const dateMatch = numericDate || MONTH_DAY.exec(text);
  if (!dateMatch) return { part: '', date: '' };
  const month = spokenNumber(dateMatch[2]);
  const day = spokenNumber(dateMatch[3]);
  const year = dateMatch[1] ? Number(dateMatch[1]) : now.getFullYear();
  const date = calendarDate(year, month, day);
  const nextYear = !dateMatch[1] && date && date < localDate(now);
  return { part: dateMatch[0], date: nextYear ? calendarDate(year + 1, month, day) : date };
}

function readClock(text: string) {
  const period = PERIOD.exec(text)?.[0] ?? '';
  const rest = text.slice(period.length).trimStart();
  const numeric = /^(\d{1,2}):(\d{2})(?!\d)/.exec(rest);
  const spoken = numeric ? null : CLOCK.exec(rest);
  const match = numeric || spoken;
  if (!match) return { length: 0, time: '', period };

  let hour = spokenNumber(match[1]);
  let minute = numeric ? Number(numeric[2]) : 0;
  if (spoken?.[2]) minute = spoken[2] === '半' ? 30 : spokenNumber(spoken[2][0]) * 15;
  if (spoken?.[3]) minute = spokenNumber(spoken[3]);

  if ((/^(午后|下午|傍晚|晚上|夜里)$/.test(period) && hour > 0 && hour < 12) ||
      (period === '中午' && hour > 0 && hour < 11)) hour += 12;
  if (period === '凌晨' && hour === 12) hour = 0;
  const time = hour >= 0 && hour < 24 && minute >= 0 && minute < 60
    ? `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}` : '';
  const length = text.length - rest.length + match[0].length;
  return { length, time, period };
}

function readTiming(text: string, now: Date) {
  const { part, date } = readDate(text, now);
  const rest = text.slice(part.length).trimStart().replace(INTENT, '');
  const clock = readClock(rest);
  if ((part && !date) || (clock.length && !clock.time) || (!date && !clock.length && !clock.period)) return;
  const afterTime = rest.slice(clock.length || clock.period.length).trimStart();
  const action = clock.length
    ? afterTime.replace(/^(?:整|之前|以前|前)\s*/, '')
    : afterTime.replace(/^(?:的话|的时候)\s*/, '');
  const timePeriod = clock.time ? '' : clock.period;
  const sourceTime = timePeriod ? part + timePeriod : text.slice(0, text.length - action.length).trim();
  return { action, taskDate: date || localDate(now), time: clock.time, timePeriod, sourceTime };
}

export function extractVoicePlans(body: string, now = new Date()): VoicePlan[] {
  const text = body.replace(/[０-９]/g, digit => String(digit.charCodeAt(0) - 0xff10)).replace(/：/g, ':');
  const plans = new Map<string, VoicePlan>();
  for (const sentence of text.split(/[。！？!?；;\r\n]+/)) {
    let pending: ReturnType<typeof readTiming>;
    for (const part of sentence.split(/[，,]+/)) {
      const clause = part.trim().replace(INTRO, '').replace(/^(今|明)(早|晚)/, (_, day, period) =>
        `${day}天${period === '早' ? '早上' : '晚上'}`
      );
      if (!clause) continue;
      const timing = readTiming(clause, now);
      const schedule = timing || pending;
      if (!schedule) continue;
      const title = (timing ? timing.action : clause).replace(INTENT, '').trim();
      if (!title || PAUSE.test(title)) {
        pending = schedule;
        continue;
      }
      pending = undefined;
      if (title.length < 2 || PAST_OR_NEGATIVE.test(title) || /了(?:啊|呀|呢|吧)?$/.test(title) ||
          (!ACTION.test(title) && !WITH_ACTION.test(title))) continue;
      const { taskDate, time, timePeriod, sourceTime } = schedule;
      const source = JSON.stringify([sourceTime, title]);
      plans.set(source, { title, taskDate, time, timePeriod, source });
    }
  }
  return Array.from(plans.values());
}
