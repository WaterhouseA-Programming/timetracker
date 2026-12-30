/**
 * store.js — signs in as Claude's own login and reads/writes the shared database.
 *
 * Uses Google's plain web addresses rather than the Firebase library, so the
 * connector has nothing to install. The login is saved by setup.js as a token,
 * never a password; disabling the login in Firebase cuts Claude off.
 */
const fs   = require('fs');
const os   = require('os');
const path = require('path');

const LOGIN_FILE = process.env.TIMETRACKER_LOGIN || path.join(os.homedir(), '.claude', 'timetracker', 'login.json');

// Set only when testing against the Firebase emulators.
const authTest = process.env.FIREBASE_AUTH_EMULATOR_HOST;
const dataTest = process.env.FIRESTORE_EMULATOR_HOST;
const authUrl  = service => authTest ? `http://${authTest}/${service}.googleapis.com/v1` : `https://${service}.googleapis.com/v1`;
const DATA_URL = dataTest ? `http://${dataTest}/v1` : 'https://firestore.googleapis.com/v1';

async function post(url, body, headers = {}) {
  const res  = await fetch(url, {
    method: 'POST', body: JSON.stringify(body), signal: AbortSignal.timeout(20_000),
    headers: { 'Content-Type': 'application/json', ...headers },
  });
  const data = await res.json().catch(() => null);
  if (res.ok) return data;
  const error = (Array.isArray(data) ? data[0] : data)?.error;
  throw Object.assign(new Error(error?.message || `Request failed (${res.status})`), { code: error?.status });
}

async function signIn(apiKey, email, password) {
  const { refreshToken } = await post(`${authUrl('identitytoolkit')}/accounts:signInWithPassword?key=${apiKey}`,
    { email, password, returnSecureToken: true });
  return refreshToken;
}

function saveLogin(login) {
  fs.mkdirSync(path.dirname(LOGIN_FILE), { recursive: true });
  fs.writeFileSync(LOGIN_FILE, JSON.stringify(login), { mode: 0o600 });
}

let login = null, session = null;
async function token() {
  if (session && session.expires > Date.now()) return session.token;
  if (!login) {
    try { login = JSON.parse(fs.readFileSync(LOGIN_FILE, 'utf8')); }
    catch { throw new Error('Claude is not signed in to TimeTracker yet. Run: node claude-connector/setup.js'); }
  }
  try {
    const r = await post(`${authUrl('securetoken')}/token?key=${login.apiKey}`,
      { grant_type: 'refresh_token', refresh_token: login.refreshToken });
    session = { token: r.id_token, expires: Date.now() + (r.expires_in - 120) * 1000 };
  } catch (e) {
    if (!e.code) throw e; // no connection, rather than a refused login
    login = null; // so running setup.js again works without a restart
    throw new Error(`TimeTracker refused Claude's login (${e.message}). Run: node claude-connector/setup.js`);
  }
  return session.token;
}

async function call(method, body) {
  const headers = { Authorization: `Bearer ${await token()}` };
  return post(`${DATA_URL}/projects/${login.projectId}/databases/(default)/documents:${method}`, body, headers);
}
const docName = p => `projects/${login.projectId}/databases/(default)/documents/${p}`;

// ── Firestore's typed values <-> plain ones ──────────────────────────────────
function encode(v) {
  if (v === null)              return { nullValue: null };
  if (typeof v === 'string')   return { stringValue: v };
  if (typeof v === 'boolean')  return { booleanValue: v };
  if (typeof v === 'number')   return Number.isInteger(v) ? { integerValue: String(v) } : { doubleValue: v };
  if (Array.isArray(v))        return { arrayValue: { values: v.map(encode) } };
  return { mapValue: { fields: encodeFields(v) } };
}
const encodeFields = o => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, encode(v)]));

function decode(v) {
  if ('integerValue' in v)   return Number(v.integerValue);
  if ('timestampValue' in v) return Date.parse(v.timestampValue);
  if ('arrayValue' in v)     return (v.arrayValue.values || []).map(decode);
  if ('mapValue' in v)       return decodeFields(v.mapValue.fields);
  return Object.values(v)[0];
}
const decodeFields = (f = {}) => Object.fromEntries(Object.entries(f).map(([k, v]) => [k, decode(v)]));
const decodeDoc = d => ({ ...decodeFields(d.fields), id: d.name.split('/').pop(), _version: d.updateTime });

// ── Reading and writing ──────────────────────────────────────────────────────
/** Documents in a collection, optionally only those whose field has one of the values. */
async function list(collection, field, values) {
  const where = field && { fieldFilter: { field: { fieldPath: field }, op: 'IN', value: encode(values) } };
  const rows  = await call('runQuery', { structuredQuery: { from: [{ collectionId: collection }], where } });
  return rows.filter(r => r.document).map(r => decodeDoc(r.document));
}

async function get(collection, id) {
  if (!/^[\w-]+$/.test(id)) throw new Error(`"${id}" is not a valid id.`);
  await token();
  const [r] = await call('batchGet', { documents: [docName(`${collection}/${id}`)] });
  if (!r.found) throw new Error(`Nothing found with id ${id}. It may have been deleted.`);
  return decodeDoc(r.found);
}

const newId = () => [...crypto.getRandomValues(new Uint8Array(20))].map(b => (b % 36).toString(36)).join('');

const stamp = times => times.map(fieldPath => ({ fieldPath, setToServerValue: 'REQUEST_TIME' }));
const addition = (collection, id, fields, times) => ({
  update: { name: docName(`${collection}/${id}`), fields: encodeFields(fields) },
  updateTransforms: stamp(times),
  currentDocument: { exists: false },
});

/** Adds a document. `times` names the fields to stamp with the server's clock. */
async function add(collection, fields, times) {
  const id = newId();
  await token();
  await call('commit', { writes: [addition(collection, id, fields, times)] });
  return id;
}

/**
 * Changes only the fields given, on a document from get(). `nested` is for one entry in a
 * map, as [mapField, key, fields]. `alsoAdd` is a new document for the same collection, saved
 * in the same step, as [fields, times]. Refused if the document has changed since it was read.
 */
async function update(collection, doc, fields, { times = [], nested, alsoAdd } = {}) {
  const all  = { ...fields };
  const mask = Object.keys(fields);
  if (nested) {
    const [map, key, patch] = nested;
    all[map] = { [key]: patch };
    mask.push(...Object.keys(patch).map(k => `${map}.\`${key}\`.${k}`));
  }
  try {
    await call('commit', { writes: [{
      update: { name: docName(`${collection}/${doc.id}`), fields: encodeFields(all) },
      updateMask: { fieldPaths: mask },
      updateTransforms: stamp(times),
      currentDocument: { updateTime: doc._version },
    }, ...(alsoAdd ? [addition(collection, newId(), ...alsoAdd)] : [])] });
  } catch (e) {
    if (e.code !== 'FAILED_PRECONDITION') throw e;
    throw new Error('This was changed in the app a moment ago, so nothing was saved. Read it again and retry.');
  }
}

module.exports = { signIn, saveLogin, list, get, add, update, newId };
