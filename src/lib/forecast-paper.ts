import { z } from 'astro/zod';
import * as SunCalc from 'suncalc';
import counties from '../data/counties.json' with { type: 'json' };

export const paperIcons = [
  { value: 'sunny', label: 'Sunny' }, { value: 'partly_cloudy', label: 'Partly Cloudy' },
  { value: 'cloudy', label: 'Cloudy' }, { value: 'rain', label: 'Rain' }, { value: 'thunderstorm', label: 'Thunderstorms' },
] as const;
export const paperZone = 'America/Chicago';
const datePattern = /^\d{4}-\d{2}-\d{2}$/;
const temperature = z.number().nullable();
const icon = z.enum(['sunny', 'partly_cloudy', 'cloudy', 'rain', 'thunderstorm']).nullable();

export function paperDate(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: paperZone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(date);
  const part = (name: string) => parts.find((value) => value.type === name)!.value;
  return part('year') + '-' + part('month') + '-' + part('day');
}

export function nextPaperDate(date: string, days = 1) {
  const time = new Date(date + 'T12:00:00Z');
  time.setUTCDate(time.getUTCDate() + days);
  return time.toISOString().slice(0, 10);
}

function atCentralHour(date: string, hour: number) {
  const wall = Date.parse(date + 'T' + String(hour).padStart(2, '0') + ':00:00Z');
  let instant = wall + 6 * 3_600_000;
  for (let attempt = 0; attempt < 3; attempt++) {
    const parts = new Intl.DateTimeFormat('en-US', { timeZone: paperZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' }).formatToParts(instant);
    const part = (name: string) => parts.find((value) => value.type === name)!.value;
    const actual = Date.parse(part('year') + '-' + part('month') + '-' + part('day') + 'T' + part('hour') + ':' + part('minute') + ':' + part('second') + 'Z');
    instant += wall - actual;
  }
  return instant;
}

export function paperHours(date: string) {
  const hours: { time: string; label: string; nextDay: boolean }[] = [];
  const start = atCentralHour(date, 8);
  const end = atCentralHour(nextPaperDate(date), 8);
  for (let time = start; time <= end; time += 3_600_000) {
    hours.push({
      time: new Date(time).toISOString(),
      label: new Intl.DateTimeFormat('en-US', { timeZone: paperZone, hour: 'numeric' }).format(time),
      nextDay: paperDate(new Date(time)) !== date,
    });
  }
  return hours;
}

export function paperHeader(date: string, countySlug: string) {
  if (!datePattern.test(date) || new Date(date + 'T12:00:00Z').toISOString().slice(0, 10) !== date) throw new Error('Choose a valid forecast date.');
  const county = counties.find((value) => value.slug === countySlug);
  if (!county) throw new Error('Choose a West Tennessee sunrise and sunset location.');
  const times = SunCalc.getTimes(new Date(atCentralHour(date, 12)), county.lat, county.lon);
  if (!times.sunrise || !times.sunset) throw new Error('Sunrise and sunset are unavailable for this date.');
  return {
    date, countySlug, sunrise: times.sunrise.toISOString(), sunset: times.sunset.toISOString(),
    day: new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', weekday: 'long' }).format(new Date(date + 'T12:00:00Z')),
    location: county.place + ', TN', hours: paperHours(date),
    dates: Array.from({ length: 7 }, (_, index) => nextPaperDate(date, index)),
  };
}

export const forecastPaperSchema = z.object({
  id: z.string().regex(/^\d{4}-\d{2}-\d{2}-[a-f0-9]{8}$/),
  date: z.string().regex(datePattern), area: z.string().trim().min(1).max(120),
  countySlug: z.string().refine((slug) => counties.some((county) => county.slug === slug)),
  openedAt: z.iso.datetime(), updatedAt: z.iso.datetime(),
  sunrise: z.iso.datetime(), sunset: z.iso.datetime(),
  daily: z.array(z.object({ date: z.string().regex(datePattern), high: temperature, low: temperature, icon, sky: z.string().max(160) })).length(7),
  hourly: z.array(z.object({ time: z.iso.datetime(), temperature, condition: z.string().max(160), wind: z.string().max(100) })).min(24).max(26),
  notes: z.string().max(15_000),
}).superRefine((paper, context) => {
  try {
    const expected = paperHeader(paper.date, paper.countySlug);
    if (paper.daily.some((day, index) => day.date !== expected.dates[index])) context.addIssue({ code: 'custom', message: 'The seven daily dates must match the paper date.' });
    if (paper.hourly.length !== expected.hours.length || paper.hourly.some((hour, index) => hour.time !== expected.hours[index]?.time)) context.addIssue({ code: 'custom', message: 'Include every hour from 8 AM through 8 AM the following day.' });
  } catch { context.addIssue({ code: 'custom', message: 'Choose a valid forecast date and location.' }); }
});

export type ForecastPaperData = z.infer<typeof forecastPaperSchema>;

export function blankForecastPaper(id: string, now = new Date(), date = paperDate(now), countySlug = 'madison'): ForecastPaperData {
  const header = paperHeader(date, countySlug);
  return {
    id, date, area: 'West Tennessee', countySlug, openedAt: now.toISOString(), updatedAt: now.toISOString(),
    sunrise: header.sunrise, sunset: header.sunset,
    daily: header.dates.map((day) => ({ date: day, high: null, low: null, icon: null, sky: '' })),
    hourly: header.hours.map((hour) => ({ time: hour.time, temperature: null, condition: '', wind: '' })), notes: '',
  };
}

export function paperClock(time: string) {
  return new Intl.DateTimeFormat('en-US', { timeZone: paperZone, hour: 'numeric', minute: '2-digit', timeZoneName: 'short' }).format(new Date(time));
}

export function paperTitle(date: string) {
  return new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' }).format(new Date(date + 'T12:00:00Z'));
}

const escape = (value: unknown) => String(value ?? '').replace(/[&<>"']/g, (character) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character]!);
const degrees = (value: number | null) => value === null ? '—' : escape(value) + '°';

export function renderForecastPaper(paper: ForecastPaperData, { logoUrl = '/brand/hamblin-weather.png', iconBase = '/brand/extended/icons/' } = {}) {
  const slots = paperHours(paper.date);
  const hours = (rows: ForecastPaperData['hourly'], offset: number) => rows.map((hour, index) => `<div class="paper-hour"><time datetime="${escape(hour.time)}">${escape(slots[offset + index].label)}</time><span class="paper-hour-date">${slots[offset + index].nextDay ? 'Next day' : '&nbsp;'}</span><strong>${degrees(hour.temperature)}</strong><span>${escape(hour.condition) || '—'}</span><span class="paper-wind">${escape(hour.wind) || '—'}</span></div>`).join('');
  const daily = paper.daily.map((day) => `<section class="paper-day"><h3>${escape(new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', weekday: 'short' }).format(new Date(day.date + 'T12:00:00Z')))}<span>${escape(new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', month: 'short', day: 'numeric' }).format(new Date(day.date + 'T12:00:00Z')))}</span></h3>${day.icon ? `<img src="${escape(iconBase + day.icon + '.png')}" alt="${escape(paperIcons.find((value) => value.value === day.icon)!.label)}" width="90" height="76">` : '<div class="paper-empty-sky" aria-label="Sky condition not entered">—</div>'}<p class="paper-sky">${escape(day.sky) || (day.icon ? escape(paperIcons.find((value) => value.value === day.icon)!.label) : '—')}</p><dl><div><dt>High</dt><dd>${degrees(day.high)}</dd></div><div><dt>Low</dt><dd>${degrees(day.low)}</dd></div></dl></section>`).join('');
  return `<article class="forecast-paper"><header class="paper-masthead"><div class="paper-brand"><img src="${escape(logoUrl)}" alt="Hamblin Weather" width="210" height="94"><div><p>Hamblin’s Forecast Paper</p><h2>${escape(paperTitle(paper.date))}</h2><span>${escape(paper.area)}</span></div></div><dl class="paper-header-details"><div><dt>Prepared</dt><dd><time datetime="${escape(paper.openedAt)}">${escape(paperClock(paper.openedAt))}</time></dd></div><div><dt>Sunrise</dt><dd>${escape(paperClock(paper.sunrise))}</dd></div><div><dt>Sunset</dt><dd>${escape(paperClock(paper.sunset))}</dd></div></dl><p class="paper-sun-location">Sunrise and sunset for ${escape(counties.find((county) => county.slug === paper.countySlug)!.place)}, TN · Temperatures in °F · Central Time</p></header><section class="paper-section"><h2>Seven-Day Outlook</h2><div class="paper-days">${daily}</div></section><section class="paper-section"><div class="paper-section-heading"><h2>Hourly Forecast</h2><span>8 AM through 8 AM the following day</span></div><h3 class="paper-hour-group">Daytime</h3><div class="paper-hours">${hours(paper.hourly.slice(0, 12), 0)}</div><h3 class="paper-hour-group">Overnight and Next Morning</h3><div class="paper-hours">${hours(paper.hourly.slice(12), 12)}</div><p class="paper-hours-key">Hourly cells show temperature, condition, and wind.</p></section><section class="paper-notes paper-section"><h2>Forecast Notes</h2><p>${escape(paper.notes) || 'No additional notes.'}</p></section></article>`;
}
