// When to read TheBus only to keep score of its live times (accuracy.js): two separate hours a day, a different pair
// each day, so that every hour from 5 AM to midnight comes round about every ten days. About 20,000 calls a day of the
// 225,000 allowed. Both hours start on the hour, Hawaii time. Times here are in milliseconds.
const HST = -10 * 3600000, HOUR = 3600000, DAY = 86400000, FIRST = 5, HOURS = 19;
export const LONG = 75 * 60000;      // 75 minutes, so a bus forecast 30 minutes ahead has time to arrive
export function hoursOn(day) { const a = day * 2 % HOURS, b = (day * 2 + 1) % HOURS; return [(a * 7) % HOURS + FIRST, (b * 7) % HOURS + FIRST].sort((x, y) => x - y); }
const starts = ms => { const d = Math.floor((ms + HST) / DAY), out = []; for (const day of [d - 1, d, d + 1]) for (const h of hoursOn(day)) out.push(day * DAY - HST + h * HOUR); return out; };
export const studying = ms => starts(ms).some(s => ms >= s && ms < s + LONG);
export function nextStudy(ms) { return Math.min(...starts(ms).filter(s => s > ms)); }
