// Proves one agency can never reach another's data, and that roles hold inside
// an agency. Runs against the local Firestore emulator: `npm test` (needs Java 25).
// The demo- project id means the emulator cannot contact a real project.
import { test, before, beforeEach, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { initializeTestEnvironment, assertFails, assertSucceeds } from '@firebase/rules-unit-testing';
import {
  doc, collection, collectionGroup, query, where, getDoc, getDocs,
  setDoc, updateDoc, deleteDoc, writeBatch, runTransaction, Timestamp, setLogLevel,
} from 'firebase/firestore';

setLogLevel('silent'); // denied writes are the point here, not noise
const RULES = readFileSync(new URL('../firestore.rules', import.meta.url), 'utf8');
const entry = userId => ({ userId, customerId: 'c', projectId: 'p', startTime: 1000, endTime: 61000, duration: 60 });

// One valid document per collection: [id, data, a harmless edit].
const fixtures = uid => ({
  customers:       ['x', { name: 'Acme' }, { name: 'Acme 2' }],
  projects:        ['x', { name: 'Site', customerId: 'x' }, { name: 'Site 2' }],
  tasks:           ['x', { title: 'Build' }, { title: 'Build 2' }],
  ideas:           ['x', { title: 'Idea' }, { title: 'Idea 2' }],
  proposals:       ['x', { title: 'Pitch' }, { title: 'Pitch 2' }],
  budgetAlerts:    ['x', { level: 80 }, { level: 100 }],
  entries:         ['x', entry(uid), { duration: 120 }],
  customerBilling: ['x', { billingAddress: '1 High St' }, { billingAddress: '2 High St' }],
  projectBilling:  ['x', { rateOverride: 80 }, { rateOverride: 90 }],
  settings:        ['app', { billingRate: 75 }, { billingRate: 85 }],
  counters:        ['invoices', { last: 1, invoiceId: 'x' }, { last: 2 }],
  invoices:        ['x', { seq: 1, number: 'INV-001', status: 'draft' }, { status: 'sent' }],
});
const COLLECTIONS  = Object.keys(fixtures('u'));
const ADMIN_ONLY   = ['customerBilling', 'projectBilling', 'settings', 'counters', 'invoices'];
const SHARED       = COLLECTIONS.filter(c => !ADMIN_ONLY.includes(c));
const ADMIN_EDITED = ['customers', 'projects'];

let env;
const user = (uid, verified = true) => env.authenticatedContext(uid, { email: `${uid}@example.com`, email_verified: verified }).firestore();
const at   = (db, org, ...path) => doc(db, 'orgs', org, ...path);
const seed = fn => env.withSecurityRulesDisabled(ctx => fn(ctx.firestore()));

async function makeOrg(db, org, status, extra = {}) {
  await setDoc(doc(db, 'orgs', org), { name: org, status, plan: 'small', seats: 10, ...extra });
  for (const role of ['owner', 'admin', 'member']) {
    await setDoc(at(db, org, 'members', `${org}-${role}`), { role });
    await setDoc(doc(db, 'users', `${org}-${role}`), { orgs: [org] });
  }
  for (const [c, [id, data]] of Object.entries(fixtures(`${org}-member`))) await setDoc(at(db, org, c, id), data);
}

before(async () => {
  env = await initializeTestEnvironment({ projectId: 'demo-timetracker', firestore: { rules: RULES } });
});
beforeEach(async () => {
  await env.clearFirestore();
  await seed(async db => {
    await makeOrg(db, 'a', 'active');
    await makeOrg(db, 'b', 'active');
    await makeOrg(db, 'lapsed', 'lapsed');
    await makeOrg(db, 'trial', 'trial', { trialEndsAt: Timestamp.fromMillis(Date.now() + 864e5) });
    await makeOrg(db, 'expired', 'trial', { trialEndsAt: Timestamp.fromMillis(Date.now() - 864e5) });
  });
});
after(() => env?.cleanup());

test('every collection in the rules has a fixture here', () => {
  const named = [...RULES.matchAll(/match \/(\w+)\/\{/g)].map(m => m[1])
    .filter(n => !['databases', 'users', 'orgs', 'members'].includes(n));
  assert.deepEqual([...new Set(named)].sort(), [...COLLECTIONS].sort());
});

describe('outsiders get nothing from agency B', () => {
  const outsiders = {
    "agency A's owner":                  () => user('a-owner'),
    "agency A's member":                 () => user('a-member'),
    'a signed-up user with no agency':   () => user('stranger'),
    'a visitor who is not signed in':    () => env.unauthenticatedContext().firestore(),
    "B's own owner with an unverified email": () => user('b-owner', false),
  };
  for (const [who, connect] of Object.entries(outsiders)) {
    for (const c of COLLECTIONS) {
      test(`${who}: ${c}`, async () => {
        const db = connect();
        const [id, data, edit] = fixtures('a-owner')[c];
        await assertFails(getDoc(at(db, 'b', c, id)));
        await assertFails(getDocs(collection(db, 'orgs', 'b', c)));
        await assertFails(setDoc(at(db, 'b', c, 'new'), data));
        await assertFails(updateDoc(at(db, 'b', c, id), edit));
        await assertFails(deleteDoc(at(db, 'b', c, id)));
        await assertFails(getDocs(collectionGroup(db, c)));
      });
    }
    test(`${who}: the agency record and its people`, async () => {
      const db = connect();
      await assertFails(getDoc(doc(db, 'orgs', 'b')));
      await assertFails(updateDoc(doc(db, 'orgs', 'b'), { name: 'Taken' }));
      await assertFails(getDoc(at(db, 'b', 'members', 'b-owner')));
      await assertFails(getDocs(collection(db, 'orgs', 'b', 'members')));
      await assertFails(setDoc(at(db, 'b', 'members', 'a-owner'), { role: 'owner' }));
      await assertFails(setDoc(at(db, 'b', 'members', 'stranger'), { role: 'member' }));
      await assertFails(getDocs(collection(db, 'orgs')));
      await assertFails(setDoc(doc(db, 'orgs', 'mine'), { name: 'mine', status: 'active' }));
    });
  }
  test('filtering by your own user id does not open another agency', async () => {
    const db = user('a-owner');
    await assertFails(getDocs(query(collection(db, 'orgs', 'b', 'entries'), where('userId', '==', 'a-owner'))));
  });
  test('removing a person cuts them off', async () => {
    await assertSucceeds(getDoc(at(user('b-member'), 'b', 'tasks', 'x')));
    await seed(db => deleteDoc(at(db, 'b', 'members', 'b-member')));
    await assertFails(getDoc(at(user('b-member'), 'b', 'tasks', 'x')));
  });
  test('an unknown role grants nothing', async () => {
    await seed(db => setDoc(at(db, 'b', 'members', 'odd'), { role: 'guest' }));
    await assertFails(getDoc(at(user('odd'), 'b', 'tasks', 'x')));
  });
});

describe('accounts', () => {
  test('you can read only your own user record, and change none', async () => {
    const db = user('a-owner');
    await assertSucceeds(getDoc(doc(db, 'users', 'a-owner')));
    await assertFails(getDoc(doc(db, 'users', 'b-owner')));
    await assertFails(getDocs(collection(db, 'users')));
    await assertFails(setDoc(doc(db, 'users', 'a-owner'), { orgs: ['a', 'b'] }));
  });
  test('nobody, owner included, can change roles, plan, status or seats', async () => {
    for (const role of ['owner', 'admin', 'member']) {
      const db = user(`a-${role}`);
      await assertFails(updateDoc(at(db, 'a', 'members', `a-${role}`), { role: 'owner' }));
      await assertFails(setDoc(at(db, 'a', 'members', 'friend'), { role: 'member' }));
      await assertFails(deleteDoc(at(db, 'a', 'members', 'a-owner')));
      await assertFails(updateDoc(doc(db, 'orgs', 'a'), { plan: 'big' }));
      await assertFails(updateDoc(doc(db, 'orgs', 'a'), { status: 'active', name: 'A', seats: 99 }));
      await assertFails(deleteDoc(doc(db, 'orgs', 'a')));
    }
  });
  test('admins can rename the agency, members cannot', async () => {
    await assertSucceeds(updateDoc(doc(user('a-admin'), 'orgs', 'a'), { name: 'New name' }));
    await assertFails(updateDoc(doc(user('a-member'), 'orgs', 'a'), { name: 'Nope' }));
  });
  test('members can see who is in their agency', async () => {
    await assertSucceeds(getDocs(collection(user('a-member'), 'orgs', 'a', 'members')));
  });
});

describe('inside an agency', () => {
  for (const c of COLLECTIONS) {
    test(`owner and admin can read and edit ${c}`, async () => {
      for (const role of ['owner', 'admin']) {
        const db = user(`a-${role}`);
        const [id, , edit] = fixtures('a-member')[c];
        await assertSucceeds(getDocs(collection(db, 'orgs', 'a', c)));
        // The counter only goes up, so each role needs the next number.
        await assertSucceeds(updateDoc(at(db, 'a', c, id), c === 'counters' ? { last: role === 'owner' ? 2 : 3 } : edit));
      }
    });
  }
  for (const c of ADMIN_ONLY) {
    test(`members cannot touch ${c}`, async () => {
      const db = user('a-member');
      const [id, data, edit] = fixtures('a-member')[c];
      await assertFails(getDoc(at(db, 'a', c, id)));
      await assertFails(getDocs(collection(db, 'orgs', 'a', c)));
      await assertFails(setDoc(at(db, 'a', c, 'new'), data));
      await assertFails(updateDoc(at(db, 'a', c, id), edit));
      await assertFails(deleteDoc(at(db, 'a', c, id)));
    });
  }
  for (const c of SHARED) {
    test(`members can read and add ${c}`, async () => {
      const db = user('a-member');
      const [id, data, edit] = fixtures('a-member')[c];
      await assertSucceeds(getDocs(collection(db, 'orgs', 'a', c)));
      await assertSucceeds(setDoc(at(db, 'a', c, 'new'), data));
      const check = ADMIN_EDITED.includes(c) ? assertFails : assertSucceeds;
      await check(updateDoc(at(db, 'a', c, id), edit));
      await check(deleteDoc(at(db, 'a', c, id)));
    });
  }
  test('rates and billing addresses are refused on documents members can read', async () => {
    const db = user('a-owner');
    await assertFails(updateDoc(at(db, 'a', 'projects', 'x'), { rateOverride: 90 }));
    await assertFails(setDoc(at(db, 'a', 'projects', 'new'), { name: 'P', rateOverride: 90 }));
    await assertFails(updateDoc(at(db, 'a', 'customers', 'x'), { billingAddress: '1 High St' }));
  });
  test('only admins can set an hours budget', async () => {
    await assertSucceeds(setDoc(at(user('a-member'), 'a', 'projects', 'n1'), { name: 'P', budgetHours: null }));
    await assertFails(setDoc(at(user('a-member'), 'a', 'projects', 'n2'), { name: 'P', budgetHours: 10 }));
    await assertSucceeds(setDoc(at(user('a-admin'), 'a', 'projects', 'n3'), { name: 'P', budgetHours: 10 }));
  });
  test('settings accepts only the two known documents', async () => {
    await assertFails(setDoc(at(user('a-owner'), 'a', 'settings', 'other'), { x: 1 }));
  });
  test('an unlisted collection is closed', async () => {
    await assertFails(setDoc(at(user('a-owner'), 'a', 'surprise', 'x'), { x: 1 }));
    await assertFails(setDoc(doc(user('a-owner'), 'customers', 'x'), { x: 1 }));
  });
});

describe('time entries', () => {
  test('nobody can log time as someone else', async () => {
    await assertFails(setDoc(at(user('a-member'), 'a', 'entries', 'n'), entry('a-owner')));
    await assertFails(setDoc(at(user('a-owner'), 'a', 'entries', 'n'), entry('a-member')));
    const { userId, ...anonymous } = entry('a-member');
    await assertFails(setDoc(at(user('a-member'), 'a', 'entries', 'n'), anonymous));
  });
  test("members cannot change a colleague's entry, admins can", async () => {
    await seed(db => setDoc(at(db, 'a', 'entries', 'owners'), entry('a-owner')));
    await assertFails(updateDoc(at(user('a-member'), 'a', 'entries', 'owners'), { duration: 1 }));
    await assertFails(deleteDoc(at(user('a-member'), 'a', 'entries', 'owners')));
    await assertSucceeds(updateDoc(at(user('a-admin'), 'a', 'entries', 'owners'), { duration: 1 }));
    await assertSucceeds(deleteDoc(at(user('a-admin'), 'a', 'entries', 'owners')));
  });
  test('an entry cannot be reassigned or given a bad duration', async () => {
    await assertFails(updateDoc(at(user('a-admin'), 'a', 'entries', 'x'), { userId: 'a-admin' }));
    await assertFails(updateDoc(at(user('a-member'), 'a', 'entries', 'x'), { duration: -5 }));
    await assertFails(updateDoc(at(user('a-member'), 'a', 'entries', 'x'), { duration: 'lots' }));
  });
});

describe('invoice numbers', () => {
  // When two people invoice at once, the rules reject the slower one's stale
  // number with permission-denied, which the SDK does not retry by itself. The
  // apps must retry like this too.
  const issue = async (db, org, id, tries = 5) => {
    try { return await issueOnce(db, org, id); }
    catch (e) {
      if (e.code !== 'permission-denied' || tries <= 1) throw e;
      return issue(db, org, id, tries - 1);
    }
  };
  const issueOnce = (db, org, id) => runTransaction(db, async tx => {
    const counter = at(db, org, 'counters', 'invoices');
    const seq = ((await tx.get(counter)).data()?.last || 0) + 1;
    tx.set(counter, { last: seq, invoiceId: id });
    tx.set(at(db, org, 'invoices', id), { seq, number: `INV-${seq}`, status: 'draft' });
    return seq;
  });
  test('two admins invoicing at once get different numbers', async () => {
    const seqs = await Promise.all([issue(user('a-owner'), 'a', 'i1'), issue(user('a-admin'), 'a', 'i2')]);
    assert.deepEqual(seqs.sort(), [2, 3]);
    const saved = await getDocs(collection(user('a-owner'), 'orgs', 'a', 'invoices'));
    assert.deepEqual(saved.docs.map(d => d.data().seq).sort(), [1, 2, 3]);
  });
  test('the first ever invoice works', async () => {
    await seed(async db => { await deleteDoc(at(db, 'a', 'counters', 'invoices')); await deleteDoc(at(db, 'a', 'invoices', 'x')); });
    assert.equal(await issue(user('a-owner'), 'a', 'first'), 1);
  });
  test('a number cannot be reused, skipped past the counter, or shared', async () => {
    const db = user('a-owner');
    await assertFails(setDoc(at(db, 'a', 'invoices', 'dup'), { seq: 1, number: 'INV-001' }));
    await assertFails(setDoc(at(db, 'a', 'invoices', 'ahead'), { seq: 9, number: 'INV-009' }));
    const batch = writeBatch(db);
    batch.set(at(db, 'a', 'counters', 'invoices'), { last: 2, invoiceId: 'one' });
    batch.set(at(db, 'a', 'invoices', 'one'), { seq: 2, number: 'INV-002' });
    batch.set(at(db, 'a', 'invoices', 'two'), { seq: 2, number: 'INV-002' });
    await assertFails(batch.commit());
  });
  test('the counter cannot go backwards or be deleted, and numbers are fixed', async () => {
    const db = user('a-owner');
    await assertFails(setDoc(at(db, 'a', 'counters', 'invoices'), { last: 1, invoiceId: 'z' }));
    await assertFails(deleteDoc(at(db, 'a', 'counters', 'invoices')));
    await assertFails(updateDoc(at(db, 'a', 'invoices', 'x'), { number: 'INV-777' }));
    await assertFails(updateDoc(at(db, 'a', 'invoices', 'x'), { seq: 7 }));
  });
});

describe('lapsed agencies and trials', () => {
  for (const org of ['lapsed', 'expired']) {
    test(`${org}: can read everything, change nothing`, async () => {
      const db = user(`${org}-owner`);
      for (const c of COLLECTIONS) {
        const [id, , edit] = fixtures(`${org}-owner`)[c];
        await assertSucceeds(getDocs(collection(db, 'orgs', org, c)));
        await assertFails(updateDoc(at(db, org, c, id), edit));
        await assertFails(deleteDoc(at(db, org, c, id)));
      }
      await assertFails(setDoc(at(db, org, 'tasks', 'new'), { title: 'T' }));
      await assertFails(setDoc(at(db, org, 'entries', 'new'), entry(`${org}-owner`)));
      await assertFails(updateDoc(doc(db, 'orgs', org), { name: 'N' }));
    });
  }
  test('a live trial can write', async () => {
    await assertSucceeds(setDoc(at(user('trial-member'), 'trial', 'tasks', 'new'), { title: 'T' }));
  });
});
