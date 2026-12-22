/**
 * claude-capacity.js — sidebar panel data: how much of this week's Claude
 * allowance is left, and whether to turn effort up to Max while it lasts.
 *
 * Desktop only, unlike most features: it reads files the Claude app keeps on
 * this PC, which the PWA cannot reach.
 *   plan-usage-history.json               percent of the week used ("sd"). Claude adds
 *                                         a reading when it starts, then now and again.
 *   claude-code-sessions/…/local_*.json   the effort level of each session
 *
 * Neither holds the reset time, so settings.json needs one known weekly reset:
 *   "claudeWeeklyReset": "2026-01-06T09:00:00Z"
 * Without it, or without Claude on the PC, the panel stays hidden.
 *
 * Claude does not document these files, so anything unexpected is "No reading".
 */

const fs   = require('fs/promises');
const path = require('path');

const USAGE_FILE = 'plan-usage-history.json';
const DAY  = 24 * 60 * 60_000;
const WEEK = 7 * DAY;

// "Plenty left" means at least this percentage of the week is on course to go unused.
const SPARE_WORTH_USING = 25;

const EFFORT_NAMES = { low: 'Low', medium: 'Medium', high: 'High', xhigh: 'Extra high', max: 'Max' };

function nextReset(knownReset, t) {
  return knownReset + WEEK * (Math.floor((t - knownReset) / WEEK) + 1);
}

// Percentage of the week that goes unused if usage carries on as it has so far.
// A day at an even pace is mixed in, so a quiet morning after a reset does not
// read as a wasted week.
function spare(used, takenAt, resetsAt) {
  const remaining = resetsAt - takenAt;
  const perMs = (used + 100 * DAY / WEEK) / (WEEK - remaining + DAY);
  return 100 - used - perMs * remaining;
}

function clock(t, now) {
  const at   = new Date(t);
  const time = at.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  if (at.toDateString() === new Date(now).toDateString()) return { day: 'today', time };
  if (at.toDateString() === new Date(now + DAY).toDateString()) return { day: 'tomorrow', time };
  return { day: at.toLocaleDateString([], { weekday: 'short' }), time };
}

function judge({ used, takenAt, resetMoved, effort }, knownReset, now) {
  const reset = clock(nextReset(knownReset, now), now);
  const panel = {
    mood: 'quiet', left: null, detail: 'No reading yet',
    reset: resetMoved ? 'Reset time has changed' : `Resets ${reset.day} ${reset.time}`,
    session: effort ? `Last session on ${EFFORT_NAMES[effort] || effort}` : '',
  };
  if (used === null || nextReset(knownReset, takenAt) <= now) return { ...panel, headline: 'New week' };

  const taken = clock(takenAt, now);
  panel.left   = Math.max(0, 100 - used);
  panel.detail = `${Math.round(panel.left)}% left, as of ${taken.day === 'today' ? '' : taken.day + ' '}${taken.time}`;

  // The pace means nothing if the week does not end when we think it does.
  if (resetMoved) return { ...panel, headline: 'Check reset' };
  if (spare(used, takenAt, nextReset(knownReset, takenAt)) < SPARE_WORTH_USING) return { ...panel, headline: 'On pace' };
  return effort === 'max' ? { ...panel, headline: 'On Max' } : { ...panel, headline: 'Go Max', mood: 'go' };
}

function parseUsage(json, knownReset) {
  const { samples } = JSON.parse(json);
  const account = samples.at(-1)?.org;
  let used = null, takenAt = null, resetMoved = false;
  for (const { t, org, u } of samples) {
    if (org !== account || typeof u.sd !== 'number') continue;
    // Usage only falls at a reset, so a fall at any other time means it has moved.
    if (used !== null && u.sd < used) resetMoved = nextReset(knownReset, takenAt) > t;
    used = u.sd;
    takenAt = t;
  }
  return { used, takenAt, resetMoved };
}

// Effort of the session used most recently, leaving out scheduled tasks.
async function lastEffort(dir) {
  const root  = path.join(dir, 'claude-code-sessions');
  const names = (await fs.readdir(root, { recursive: true })).filter(n => /^local_.*\.json$/.test(path.basename(n)));
  const files = await Promise.all(names.map(async n => {
    const file = path.join(root, n);
    return { file, savedAt: (await fs.stat(file)).mtimeMs };
  }));
  let last = { lastActivityAt: 0 };
  for (const { file, savedAt } of files.sort((a, b) => b.savedAt - a.savedAt)) {
    if (savedAt < last.lastActivityAt) break; // saved before that session was last used
    const s = JSON.parse(await fs.readFile(file, 'utf8'));
    if (!s.isArchived && !s.scheduledTaskId && s.lastActivityAt > last.lastActivityAt) last = s;
  }
  return last.effort;
}

async function claudeDataDir() {
  const root  = path.join(process.env.LOCALAPPDATA || '', 'Claude-Data');
  const names = await fs.readdir(root).catch(() => []);
  const dirs  = await Promise.all(names.map(async n => {
    const dir = path.join(root, n);
    return { dir, savedAt: await fs.stat(path.join(dir, USAGE_FILE)).then(s => s.mtimeMs, () => 0) };
  }));
  return dirs.filter(d => d.savedAt).sort((a, b) => b.savedAt - a.savedAt)[0]?.dir;
}

// Resolves to null when the panel should stay hidden.
async function claudeCapacity(weeklyReset, now = Date.now()) {
  const knownReset = Date.parse(weeklyReset);
  if (Number.isNaN(knownReset)) return null;
  const dir = await claudeDataDir();
  if (!dir) return null;
  try {
    const usage = parseUsage(await fs.readFile(path.join(dir, USAGE_FILE), 'utf8'), knownReset);
    return judge({ ...usage, effort: await lastEffort(dir) }, knownReset, now);
  } catch (e) {
    console.warn('Claude capacity:', e.message);
    return { mood: 'quiet', left: null, headline: 'No reading', detail: "Can't read Claude's files", reset: '', session: '' };
  }
}

module.exports = { claudeCapacity, judge, parseUsage };
