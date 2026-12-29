/**
 * setup.js — signs Claude in to TimeTracker, once. Run it in a terminal:
 *   node claude-connector/setup.js
 * The password is used to sign in and is not saved.
 */
const fs   = require('fs');
const path = require('path');
const readline = require('readline');
const { signIn, saveLogin } = require('./store');

function appConfig() {
  try {
    const { fbConfig } = JSON.parse(fs.readFileSync(path.join(process.env.APPDATA, 'timetracker', 'settings.json'), 'utf8'));
    if (fbConfig?.apiKey && fbConfig?.projectId) return fbConfig;
  } catch {}
  throw new Error('Open the TimeTracker app and connect it to Firebase first.');
}

function ask(question, hidden) {
  return new Promise(resolve => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    rl.question(question, answer => { rl.close(); if (hidden) console.log(); resolve(answer); });
    if (hidden) rl._writeToOutput = () => {}; // set after the question has been shown
  });
}

(async () => {
  const { apiKey, projectId } = appConfig();
  const email = (await ask("Claude's email: ")).trim().toLowerCase();
  // firestore.rules limits logins by this name. Any other would have full access.
  if (!email.startsWith('claude@')) throw new Error('Use the separate login you made for Claude. It has to start with claude@');
  const password = await ask("Claude's password (it won't show as you type): ", true);
  saveLogin({ apiKey, projectId, refreshToken: await signIn(apiKey, email, password) });
  console.log('Done. Claude is signed in to TimeTracker.');
})().catch(e => {
  console.error(e.message.startsWith('INVALID_') ? 'That email or password is not right.' : e.message);
  process.exitCode = 1;
});
