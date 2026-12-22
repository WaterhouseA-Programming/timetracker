/**
 * Claude Code add-on: after every reply, saves how much of the week's Claude
 * allowance is used, for the panel in TimeTracker's sidebar (src/claude-capacity.js).
 * It writes one small file on this PC and makes no requests of its own, so it uses
 * none of the allowance.
 *
 * To install it, copy the claude-addon folder to ~/.claude/skills/timetracker-usage.
 * Claude sessions started after that load it.
 */
export function register(on) {
  on('session.measure', async ($, e, next) => {
    const week = e.rateLimits.find(limit => limit.kind === 'seven_day');
    // These move only when a reply has just come in. Without this check, a session
    // that has sat open for hours could save its old figure over a newer one.
    const isFresh = e.changed.includes('cost') || e.changed.includes('rateLimits');
    if (week?.resetsAt && isFresh) {
      const file    = `${await $.env.get('USERPROFILE')}/.claude/timetracker/usage.json`;
      const reading = { used: week.percentUsed, takenAt: await $.clock.now(), resetsAt: week.resetsAt };
      // Swapped in whole, so TimeTracker never reads a half-written file.
      await $.fs.write(`${file}.new`, JSON.stringify(reading));
      await $.fs.rename(`${file}.new`, file);
    }
    return next(e);
  });
}
