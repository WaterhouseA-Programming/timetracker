/**
 * setup.js — signs Claude in to TimeTracker, once. Run it in a terminal:
 *   node claude-connector/setup.js
 * The password is used to sign in and is not saved.
 */
const fs   = require('fs');
const path = require('path');
const { signIn, saveLogin } = require('./store');

function appConfig() {
  try {
    const { fbConfig } = JSON.parse(fs.readFileSync(path.join(process.env.APPDATA, 'timetracker', 'settings.json'), 'utf8'));
    if (fbConfig?.apiKey && fbConfig?.projectId) return fbConfig;
  } catch {}
  throw new Error('Open the TimeTracker app and connect it to Firebase first.');
}

// Reads one line key by key, so a password can show as stars.
function ask(question, hidden) {
  const { stdin, stdout } = process;
  return new Promise(resolve => {
    let answer = '';
    const read = chunk => {
      for (const c of chunk.replace(/\x1b\[[\d;]*[~A-Za-z]/g, '')) { // arrow keys and paste markers
        if (c === '\x03') { stdout.write('\n'); process.exit(1); }     // Ctrl+C
        if (c === '\r' || c === '\n') {
          if (!answer) continue;
          stdin.off('data', read).pause();
          stdin.setRawMode?.(false);
          stdout.write('\n');
          return resolve(answer);
        }
        if (c === '\b' || c === '\x7f') {
          if (answer) { answer = answer.slice(0, -1); stdout.write('\b \b'); }
        } else if (c >= ' ') { answer += c; stdout.write(hidden ? '*' : c); }
      }
    };
    stdout.write(question);
    stdin.setRawMode?.(true);
    stdin.setEncoding('utf8').on('data', read).resume();
  });
}

(async () => {
  const { apiKey, projectId } = appConfig();
  const email = (await ask("Claude's email: ")).trim().toLowerCase();
  // firestore.rules limits logins by this name. Any other would have full access.
  if (!email.startsWith('claude@')) throw new Error('Use the separate login you made for Claude. It has to start with claude@');
  const password = await ask("Claude's password (shows as stars), then Enter: ", true);
  console.log('Signing in...');
  saveLogin({ apiKey, projectId, refreshToken: await signIn(apiKey, email, password) });
  console.log('Done. Claude is signed in to TimeTracker.');
})().catch(e => {
  console.error(e.message.startsWith('INVALID_') ? 'That email or password is not right.' : e.message);
  process.exitCode = 1;
}).finally(() => process.exit()); // the open keyboard input would keep it running
