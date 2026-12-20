import { analyticsTitles } from './analytics-catalogue.js';
import { videoId } from '../assets/js/screen-catalogue.js';

const daySeconds = 86_400;
const istOffsetSeconds = 19_800;
const retentionDays = 90;
const reportingDays = new Set(['7', '30', '90']);
const visitorLimit = 12;
const localFloodLimit = 180;
const localTitleLimit = 60;
const maxVisitorBuckets = 1024;
const maxPayload = 256;
const maxCsvTitles = 5000;
export const analyticsCron = '30 18 * * *';

const visitors = new Map();
const titleRequests = new Map();
let floodMinute = -1;
let floodCount = 0;

function isoDay(day) {
  return new Date(day * daySeconds * 1000).toISOString().slice(0, 10);
}

export function analyticsDay(now) {
  return Math.floor((now + istOffsetSeconds) / daySeconds);
}

function allowVisitor(headers, now) {
  const minute = Math.floor(now / 60);
  if (minute !== floodMinute) {
    visitors.clear();
    titleRequests.clear();
    floodMinute = minute;
    floodCount = 0;
  }
  const ip = headers.get('CF-Connecting-IP');
  if (!ip || ip.length > 64 || floodCount >= localFloodLimit) return false;
  if (!visitors.has(ip) && visitors.size >= maxVisitorBuckets) return false;
  const attempts = visitors.get(ip) ?? 0;
  if (attempts >= visitorLimit) return false;
  visitors.set(ip, attempts + 1);
  return true;
}

function allowTitleRequest(id) {
  const count = titleRequests.get(id) ?? 0;
  if (count >= localTitleLimit || floodCount >= localFloodLimit) return false;
  titleRequests.set(id, count + 1);
  floodCount++;
  return true;
}

const noStore = { 'Cache-Control': 'no-store' };
const accepted = () => new Response(null, { status: 204, headers: noStore });
const json = (body, status = 200) => Response.json(body, { status, headers: noStore });

async function readBatch(request) {
  if (request.headers.get('Content-Type')?.split(';')[0].trim() !== 'application/json' ||
      Number(request.headers.get('Content-Length')) > maxPayload || !request.body) return null;
  const reader = request.body.getReader();
  const bytes = new Uint8Array(maxPayload);
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (size + value.length > bytes.length) {
        await reader.cancel();
        return null;
      }
      bytes.set(value, size);
      size += value.length;
    }
    const batch = JSON.parse(new TextDecoder().decode(bytes.subarray(0, size)));
    if (!batch || Object.keys(batch).length !== 3 || typeof batch.id !== 'string' || !videoId.test(batch.id) ||
        ![0, 1].includes(batch.views) || !Number.isInteger(batch.seconds) ||
        batch.seconds < 0 || batch.seconds > 60 || !(batch.views || batch.seconds)) return null;
    return batch;
  } catch {
    return null;
  } finally {
    reader.releaseLock();
  }
}

export async function collectAnalytics(request, env, url, now = Math.floor(Date.now() / 1000)) {
  if (request.method !== 'POST') {
    return new Response(null, { status: 405, headers: { ...noStore, Allow: 'POST' } });
  }
  const { headers } = request;
  if (headers.get('Origin') !== url.origin) return json({ error: 'Blocked' }, 403);
  if (!env.VIEWERS || headers.get('Sec-GPC') === '1' || headers.get('DNT') === '1') return accepted();
  if (!allowVisitor(headers, now)) return accepted();
  try {
    const batch = await readBatch(request);
    if (!batch) return json({ error: 'Invalid playback batch' }, 400);
    if (!allowTitleRequest(batch.id)) return accepted();
    // This binding is a coarse additional ceiling. The in-memory visitor limit
    // and the database quotas still apply when the binding is unavailable.
    const flood = await env.ANALYTICS_FLOOD?.limit({ key: 'playback' }).catch(() => null);
    if (flood && !flood.success) return accepted();
    if (!(await analyticsTitles(env, url.origin)).has(batch.id)) return accepted();
    const day = analyticsDay(Math.floor(Date.now() / 1000));
    await env.VIEWERS.prepare('INSERT INTO analytics_capture VALUES (?, ?, ?, ?)')
      .bind(day, batch.id, batch.views, batch.seconds).run();
  } catch {
    // A missing migration, quota or temporary dependency failure must not
    // affect playback or prompt a retry from the browser.
  }
  return accepted();
}

export function csvCell(value) {
  let cell = String(value ?? '');
  if (/^[\s\uFEFF]*[=+\-@]/u.test(cell) || /^[\t\r\n]/.test(cell)) cell = "'" + cell;
  return '"' + cell.replaceAll('"', '""') + '"';
}

export async function analyticsReport(request, env, url, csv, now = Math.floor(Date.now() / 1000)) {
  if (request.method !== 'GET') return new Response(null, { status: 405, headers: { ...noStore, Allow: 'GET' } });
  const days = url.searchParams.get('days') ?? '7';
  if (!reportingDays.has(days)) return json({ error: 'Choose 7, 30, or 90 days.' }, 400);
  const end = analyticsDay(now);
  const start = end + 1 - Number(days);
  try {
    const db = env.VIEWERS;
    const ready = await db?.prepare("SELECT 1 AS ready FROM sqlite_master WHERE type = 'view' AND name = 'analytics_capture'").first();
    if (!ready) return json({ error: 'Apply migration 0003 to enable VARTA analytics.' }, 503);
    const [totals, ranked, accounts] = await db.batch([
      db.prepare(`SELECT COALESCE(SUM(views), 0) AS views, COALESCE(SUM(watch_seconds), 0) AS watchSeconds
        FROM analytics_daily WHERE day BETWEEN ? AND ?`).bind(start, end),
      db.prepare(`SELECT video_id AS id, SUM(views) AS views, SUM(watch_seconds) AS watchSeconds
        FROM analytics_daily WHERE day BETWEEN ? AND ? GROUP BY video_id
        ORDER BY views DESC, watchSeconds DESC, id LIMIT ?`).bind(start, end, csv ? maxCsvTitles + 1 : 10),
      db.prepare('SELECT COUNT(*) AS registered FROM users WHERE created_at >= ? AND created_at < ?')
        .bind(start * daySeconds - istOffsetSeconds, (end + 1) * daySeconds - istOffsetSeconds),
    ]);
    if (csv && ranked.results.length > maxCsvTitles) return json({ error: 'Choose a shorter period to export this report.' }, 422);
    const titles = ranked.results.length ? await analyticsTitles(env, url.origin) : new Map();
    const top = ranked.results.map(row => ({ ...row, title: titles.get(row.id) ?? row.id }));
    const period = { from: isoDay(start), through: isoDay(end), zone: 'IST' };
    const summary = { ...totals.results[0], ...accounts.results[0] };
    if (!csv) return json({ period, summary, top });
    const rows = [
      ['From (IST)', 'Through (IST)', 'Video ID', 'Title', 'Approximate VARTA views', 'Approximate watch seconds', 'New registered accounts'],
      [period.from, period.through, '', 'All titles', summary.views, summary.watchSeconds, summary.registered],
      ...top.map(row => [period.from, period.through, row.id, row.title, row.views, row.watchSeconds, '']),
    ];
    return new Response(rows.map(row => row.map(csvCell).join(',')).join('\r\n') + '\r\n', {
      headers: {
        ...noStore, 'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename="varta-analytics-${days}-days.csv"`,
        'X-Content-Type-Options': 'nosniff',
      },
    });
  } catch {
    return json({ error: 'Analytics is temporarily unavailable. Try again shortly.' }, 503);
  }
}

export async function purgeAnalytics(db, scheduledTime) {
  if (!db) return;
  const day = analyticsDay(Math.floor(scheduledTime / 1000));
  const ready = await db.prepare("SELECT 1 AS ready FROM sqlite_master WHERE type = 'view' AND name = 'analytics_capture'").first();
  if (!ready) return;
  await db.batch([
    db.prepare('DELETE FROM analytics_daily WHERE day < ?').bind(day + 1 - retentionDays),
    db.prepare('DELETE FROM analytics_write_budget WHERE day < ?').bind(day),
  ]);
}
