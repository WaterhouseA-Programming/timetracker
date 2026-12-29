# Claude connector

Lets Claude Code on this PC read, add and update to-dos and ideas in TimeTracker. It works on the same database as both apps, so changes show straight away.

Claude cannot delete anything, or see time entries, proposals, invoices or settings.

## Setting it up

1. In the Firebase console, open Authentication, then Users, then Add user. The email has to start with `claude@` and does not need to be a real mailbox.
2. In Firestore Database, then Rules, replace everything with `firestore.rules` from this repo and publish. This is what limits Claude's login.
3. In this repo, run `node claude-connector/setup.js` and sign in with that login.
4. Run `claude mcp add --scope user timetracker -- node "<full path to>/claude-connector/server.js"`.

New Claude sessions then have it. To cut Claude off, disable its user in Firebase.

## Using it

- "Add a to-do for Smith's website: fix the contact form."
- "Work through my to-dos." Claude takes only the ones with **For Claude** switched on, writes what it did in the notes, and leaves each one for you to check and mark done. If it isn't right, press **Send back**.

A repeating to-do has to be switched on again each time it comes round.
