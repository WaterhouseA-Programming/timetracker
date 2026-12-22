/**
 * claude-capacity.js — sidebar panel data: the effort level to put Claude on.
 * Max while plenty of this week's allowance is on course to go unused, else Medium.
 *
 * Desktop only, unlike most features: it reads files on this PC, which the PWA
 * cannot reach. There are two, and the newer reading wins:
 *
 * 1. ~/.claude/timetracker/usage.json, saved after every Claude reply by the add-on
 *    in claude-addon/. This is what keeps the panel current.
 * 2. The Claude app's own plan-usage-history.json, for when the add-on is not
 *    installed. It has the percent of the week used ("sd"), but can go a day without
 *    a new reading, and Claude does not document it. It does not hold the reset
 *    time, so settings.json needs one known weekly reset:
 *      "claudeWeeklyReset": "2026-01-06T09:00:00Z"
 *
 * With neither, or with no reading for a week (no Claude on the PC, or no
 * subscription), the panel stays hidden.
 */

const fs   = require('fs/promises');
const os   = require('os');
const path = require('path');

const USAGE_FILE = 'plan-usage-history.json';
const DAY  = 24 * 60 * 60_000;
const WEEK = 7 * DAY;

// "Plenty left" means at least this percentage of the week is on course to go unused.
const SPARE_WORTH_USING = 25;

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

function advise({ used, takenAt, knownReset, resetMoved }, now) {
  const reset  = clock(nextReset(knownReset, now), now);
  const advice = {
    effort: 'Medium', used: null, detail: 'No reading yet this week',
    reset: resetMoved ? 'Reset time has changed' : `Resets ${reset.day} ${reset.time}`,
  };
  const weekEnds = nextReset(knownReset, takenAt);
  if (weekEnds <= now) return advice;

  const taken = clock(takenAt, now);
  // Used, not left, so the bar fills up the same way as Claude's own.
  advice.used   = Math.min(100, used);
  advice.detail = `${Math.round(advice.used)}% used, as of ${taken.day === 'today' ? '' : taken.day + ' '}${taken.time}`;
  // The pace means nothing if the week does not end when we think it does.
  if (!resetMoved && spare(used, takenAt, weekEnds) >= SPARE_WORTH_USING) advice.effort = 'Max';
  return advice;
}

async function addonReading() {
  const file = path.join(os.homedir(), '.claude', 'timetracker', 'usage.json');
  const { used, takenAt, resetsAt } = JSON.parse(await fs.readFile(file, 'utf8'));
  return { used, takenAt, knownReset: Date.parse(resetsAt) };
}

// The latest weekly reading in the Claude app's file, or null if there is none.
function parseUsage(json, knownReset) {
  const { samples } = JSON.parse(json);
  const account = samples.at(-1)?.org;
  let last = null;
  for (const { t, org, u } of samples) {
    if (org !== account || typeof u.sd !== 'number') continue;
    // Usage only falls at a reset, so a fall at any other time means it has moved.
    const resetMoved = last && u.sd < last.used ? nextReset(knownReset, last.takenAt) > t : !!last?.resetMoved;
    last = { used: u.sd, takenAt: t, knownReset, resetMoved };
  }
  return last;
}

// The most recently written one, if Claude has kept data in more than one place.
async function findUsageFile() {
  const root  = path.join(process.env.LOCALAPPDATA || '', 'Claude-Data');
  const names = await fs.readdir(root).catch(() => []);
  const files = await Promise.all(names.map(async n => {
    const file = path.join(root, n, USAGE_FILE);
    return { file, savedAt: await fs.stat(file).then(s => s.mtimeMs, () => 0) };
  }));
  return files.filter(f => f.savedAt).sort((a, b) => b.savedAt - a.savedAt)[0]?.file;
}

async function appReading(weeklyReset) {
  const knownReset = Date.parse(weeklyReset);
  const file = !Number.isNaN(knownReset) && await findUsageFile();
  return file ? parseUsage(await fs.readFile(file, 'utf8'), knownReset) : null;
}

// Resolves to null when the panel should stay hidden.
async function claudeCapacity(weeklyReset, now = Date.now()) {
  const [addon, app] = await Promise.allSettled([addonReading(), appReading(weeklyReset)]);
  const usage = [addon.value, app.value].filter(Boolean).sort((a, b) => b.takenAt - a.takenAt)[0];
  if (!usage && app.reason) {
    console.warn('Claude capacity:', app.reason.message);
    return { effort: 'Medium', used: null, detail: "Can't read Claude's figures", reset: '' };
  }
  return usage && now - usage.takenAt < WEEK ? advise(usage, now) : null;
}

module.exports = { claudeCapacity, advise, parseUsage };
