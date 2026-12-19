// The page's own reading of YouTube's public counters, every few minutes while it is open.
// Runs in the browser (served as site/board/live.js) and in the tests. No Node APIs here.
//
// Only the YouTube Data API, with the board's own API key, which reaches the page inside the sealed data
// (Developer Policies III.D.1.c: never in open source). An API key reads only what is public:
// views, likes, comments, subscribers, titles. Engaged views and hours stay with the run, 2 to 3 days behind.
//
// Quota per reading, from https://developers.google.com/youtube/v3/determine_quota_cost:
//   channels.list 1, playlistItems.list 1 per channel, videos.list 1 per 50 videos.
// With 3 channels and up to 100 videos that is 6 units. See README for the day's total.
//
// Every number is put on the page as YouTube gave it. Nothing is added up or worked out (III.E.4.h).

export const DATA_API = 'https://www.googleapis.com/youtube/v3';
export const LIVE_EVERY_MS = 2 * 60000;
const RECENT_UPLOADS = 5;
const SHORT_MAX_SECONDS = 180; // Same rule as fetch.mjs when YouTube gives no content type.

const num = (v) => (v === undefined || v === null || v === '' ? null : Number(v));

export function durationSeconds(iso) {
  const m = /^P(?:(\d+)D)?T?(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/.exec(iso ?? '');
  if (!m) return null;
  return (+(m[1] ?? 0)) * 86400 + (+(m[2] ?? 0)) * 3600 + (+(m[3] ?? 0)) * 60 + (+(m[4] ?? 0));
}

// A failed reading. `code` is one of the fixed words below, so the page can say what happened in plain Hebrew.
export class LiveError extends Error {
  constructor(code, detail = '') {
    super(code);
    this.code = code;
    this.detail = detail;
  }
}

function errorCode(status, body) {
  const reasons = [
    ...(body?.error?.errors ?? []).map((e) => e.reason),
    ...(body?.error?.details ?? []).map((d) => d.reason),
  ].filter(Boolean);
  if (reasons.some((r) => /referrer|referer/i.test(r))) return 'blocked';
  if (reasons.some((r) => /quota|rateLimit/i.test(r))) return 'quota';
  if (reasons.some((r) => /keyInvalid|API_KEY_INVALID|API_KEY_SERVICE_BLOCKED|accessNotConfigured/i.test(r))) return 'badkey';
  if (status === 400 && reasons.some((r) => /invalid/i.test(r))) return 'badkey';
  if (status === 401) return 'badkey';
  return 'http';
}

// Every id the page shows or is waiting for: published videos, and scheduled ones whose time has come.
export function wantedIds(data, now) {
  const ids = [];
  for (const c of data.channels ?? []) {
    for (const v of [...(c.long ?? []), ...(c.shorts ?? [])]) ids.push(v.id);
    for (const v of c.scheduled ?? []) if (Date.parse(v.at) <= now) ids.push(v.id);
  }
  return [...new Set(ids)];
}

export async function readLive({data, http = fetch, now = Date.now()}) {
  const live = data.live ?? {};
  if (!live.apiKey && !live.accessToken) throw new LiveError('nokey');
  const get = async (path, params) => {
    const query = new URLSearchParams(params);
    if (live.apiKey) query.set('key', live.apiKey);
    const init = {cache: 'no-store', referrerPolicy: 'strict-origin'};
    // A token minted for an hour is used only when testing on Yarden's computer. The hosted run never adds one.
    if (!live.apiKey) init.headers = {Authorization: `Bearer ${live.accessToken}`};
    let res;
    try {
      res = await http(`${DATA_API}/${path}?${query}`, init);
    } catch (err) {
      throw new LiveError('offline', String(err?.message ?? ''));
    }
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new LiveError(errorCode(res.status, body), `HTTP ${res.status} ${path}`);
    return body;
  };

  const channelIds = (data.channels ?? []).map((c) => c.id);
  const channels = channelIds.length
    ? (await get('channels', {part: 'statistics,contentDetails', id: channelIds.join(','), maxResults: '50'})).items ?? []
    : [];

  // A video that went up after the last run, without a schedule, shows up here.
  const recent = {};
  for (const ch of channels) {
    const uploads = ch.contentDetails?.relatedPlaylists?.uploads;
    if (!uploads) continue;
    const json = await get('playlistItems', {part: 'contentDetails', playlistId: uploads, maxResults: String(RECENT_UPLOADS)});
    recent[ch.id] = (json.items ?? []).map((i) => i.contentDetails?.videoId).filter(Boolean);
  }

  const ids = new Set(wantedIds(data, now));
  for (const list of Object.values(recent)) for (const id of list) ids.add(id);
  const all = [...ids];
  const videos = [];
  for (let i = 0; i < all.length; i += 50) {
    const json = await get('videos', {part: 'snippet,contentDetails,status,statistics', id: all.slice(i, i + 50).join(','), maxResults: '50'});
    videos.push(...(json.items ?? []));
  }
  return {channels, recent, videos, askedIds: all, at: now};
}

function liveNumbers(v) {
  return {
    views: num(v.statistics?.viewCount),
    likes: num(v.statistics?.likeCount),
    comments: num(v.statistics?.commentCount),
  };
}

function newPublished(v) {
  const seconds = durationSeconds(v.contentDetails?.duration);
  return {
    id: v.id,
    title: v.snippet?.title ?? '',
    kind: seconds !== null && seconds <= SHORT_MAX_SECONDS ? 'short' : 'long',
    duration: seconds,
    thumb: v.snippet?.thumbnails?.medium?.url ?? v.snippet?.thumbnails?.default?.url ?? null,
    publishedAt: v.snippet?.publishedAt ?? null,
    engagedViews: null, hours: null, avgViewPct: null, avgViewSeconds: null,
    impressions: null, ctr: null, reachDay: null,
  };
}

// Returns a new copy of the data with YouTube's answer in it. The data from the last run is not changed,
// so a failed reading later can fall back to it.
export function applyLive(data, answer) {
  const out = structuredClone(data);
  const byId = new Map(answer.videos.map((v) => [v.id, v]));
  const asked = new Set(answer.askedIds);
  const channelById = new Map(answer.channels.map((c) => [c.id, c]));
  const byNewest = (a, b) => String(b.publishedAt).localeCompare(String(a.publishedAt));
  for (const c of out.channels) {
    const ch = channelById.get(c.id);
    if (ch) c.subscribers = ch.statistics?.hiddenSubscriberCount ? null : num(ch.statistics?.subscriberCount);
    const isPublic = (v) => byId.get(v.id)?.status?.privacyStatus === 'public';
    // Asked about and not public any more: taken down or made private. The page follows YouTube (III.E.4.e).
    const keep = (v) => !asked.has(v.id) || isPublic(v);
    c.long = (c.long ?? []).filter(keep);
    c.shorts = (c.shorts ?? []).filter(keep);
    const known = new Set([...c.long, ...c.shorts].map((v) => v.id));
    const wentUp = [];
    c.scheduled = (c.scheduled ?? []).filter((v) => {
      if (!isPublic(v)) return true;
      wentUp.push(v.id);
      return false;
    });
    for (const id of [...wentUp, ...(answer.recent[c.id] ?? [])]) {
      const v = byId.get(id);
      if (known.has(id) || !v || v.status?.privacyStatus !== 'public') continue;
      if (v.snippet?.channelId && v.snippet.channelId !== c.id) continue;
      const item = newPublished(v);
      (item.kind === 'short' ? c.shorts : c.long).push(item);
      known.add(id);
    }
    for (const v of [...c.long, ...c.shorts]) {
      const fresh = byId.get(v.id);
      if (fresh) Object.assign(v, liveNumbers(fresh));
    }
    c.long.sort(byNewest);
    c.shorts.sort(byNewest);
  }
  out.liveAt = new Date(answer.at).toISOString();
  return out;
}
