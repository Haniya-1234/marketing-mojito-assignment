import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startTestServer, addUser } from './helpers.js';
import { openDb, migrate } from '../server/db.js';
import { createApp } from '../server/app.js';
import { digestWindow, runDigest } from '../server/lib/digest.js';

test('health check responds', async () => {
  const t = await startTestServer();
  const res = await t.request('/api/health');
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { ok: true });
  await t.close();
});

test('enquiry form creates a lead and sends a thank-you email', async () => {
  const t = await startTestServer();
  const res = await t.request('/api/leads', {
    method: 'POST',
    body: { name: 'Test Person', email: 'test@mail.example', message: 'Hello' },
  });
  assert.equal(res.status, 201);
  assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM leads').get().n, 1);
  assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM outbox').get().n, 1);
  await t.close();
});

test('enquiry form rejects a missing email', async () => {
  const t = await startTestServer();
  const res = await t.request('/api/leads', { method: 'POST', body: { name: 'A', message: 'Hi' } });
  assert.equal(res.status, 400);
  await t.close();
});

test('admin can list leads', async () => {
  const t = await startTestServer();
  addUser(t.db, { id: 1, role: 'admin', team: 'sales' });
  await t.request('/api/leads', { method: 'POST', body: { name: 'A', email: 'a@mail.example', message: 'Hi' } });
  const res = await t.request('/api/leads', { userId: 1 });
  assert.equal(res.status, 200);
  assert.equal(res.body.length, 1);
  await t.close();
});

test('migration 004 preserves existing note content from body', () => {
  const db = openDb(':memory:');
  db.exec('CREATE TABLE schema_migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL)');
  for (const file of ['001_init.sql', '002_notes.sql']) {
    db.exec(readFileSync(new URL(`../server/migrations/${file}`, import.meta.url), 'utf8'));
    db.prepare('INSERT INTO schema_migrations (name, applied_at) VALUES (?, ?)').run(file, new Date().toISOString());
  }

  addUser(db, { id: 1, role: 'admin', team: 'sales' });
  const { lastInsertRowid: leadId } = db
    .prepare('INSERT INTO leads (name, email, message) VALUES (?, ?, ?)')
    .run('Lead A', 'a@mail.example', 'Hello');
  db.prepare('INSERT INTO notes (lead_id, author_id, body) VALUES (?, ?, ?)').run(
    leadId,
    1,
    'Called customer, awaiting reply',
  );

  const ran = migrate(db);
  assert.ok(ran.includes('003_notes_content.sql'));
  assert.ok(ran.includes('004_backfill_notes_content.sql'));

  const note = db.prepare('SELECT body, content FROM notes WHERE lead_id = ?').get(leadId);
  assert.equal(note.content, 'Called customer, awaiting reply');
  assert.equal(note.body, 'Called customer, awaiting reply');
  db.close();
});

test('sales manager sees only sales leads and gets 404 for accounts leads', async () => {
  const t = await startTestServer();
  addUser(t.db, { id: 1, role: 'admin', team: 'sales' });
  addUser(t.db, { id: 2, role: 'manager', team: 'sales' });

  const salesRes = await t.request('/api/leads', {
    method: 'POST',
    body: { name: 'Sales Lead', email: 's@mail.example', message: 'Hi', team: 'sales' },
  });
  const accountsRes = await t.request('/api/leads', {
    method: 'POST',
    body: { name: 'Accounts Lead', email: 'a@mail.example', message: 'Hi', team: 'accounts' },
  });

  const managerList = await t.request('/api/leads', { userId: 2 });
  assert.equal(managerList.status, 200);
  assert.equal(managerList.body.length, 1);
  assert.equal(managerList.body[0].id, salesRes.body.id);

  const managerDetail = await t.request(`/api/leads/${accountsRes.body.id}`, { userId: 2 });
  assert.equal(managerDetail.status, 404);

  const managerNote = await t.request(`/api/leads/${accountsRes.body.id}/notes`, {
    method: 'POST',
    userId: 2,
    body: { text: 'Should be blocked' },
  });
  assert.equal(managerNote.status, 404);

  const adminList = await t.request('/api/leads', { userId: 1 });
  assert.equal(adminList.status, 200);
  assert.equal(adminList.body.length, 2);

  await t.close();
});

test('member access is restricted to own or unassigned leads in their team', async () => {
  const t = await startTestServer();
  addUser(t.db, { id: 4, role: 'member', team: 'sales' });
  addUser(t.db, { id: 5, role: 'member', team: 'sales' });

  const { lastInsertRowid: ownLeadId } = t.db
    .prepare('INSERT INTO leads (name, email, message, team, owner_id) VALUES (?, ?, ?, ?, ?)')
    .run('Own Lead', 'own@mail.example', 'Hi', 'sales', 4);
  const { lastInsertRowid: unassignedLeadId } = t.db
    .prepare('INSERT INTO leads (name, email, message, team, owner_id) VALUES (?, ?, ?, ?, ?)')
    .run('Unassigned Lead', 'un@mail.example', 'Hi', 'sales', null);
  const { lastInsertRowid: otherLeadId } = t.db
    .prepare('INSERT INTO leads (name, email, message, team, owner_id) VALUES (?, ?, ?, ?, ?)')
    .run('Other Lead', 'other@mail.example', 'Hi', 'sales', 5);

  const list = await t.request('/api/leads', { userId: 4 });
  assert.equal(list.status, 200);
  assert.deepEqual(
    list.body.map((l) => l.id).sort(),
    [Number(ownLeadId), Number(unassignedLeadId)].sort(),
  );

  const ownDetail = await t.request(`/api/leads/${ownLeadId}`, { userId: 4 });
  assert.equal(ownDetail.status, 200);

  const otherDetail = await t.request(`/api/leads/${otherLeadId}`, { userId: 4 });
  assert.equal(otherDetail.status, 404);

  const otherNote = await t.request(`/api/leads/${otherLeadId}/notes`, {
    method: 'POST',
    userId: 4,
    body: { text: 'Should be blocked' },
  });
  assert.equal(otherNote.status, 404);

  await t.close();
});

test('sequential duplicate submission_id is idempotent', async () => {
  const t = await startTestServer();
  const payload = { name: 'A', email: 'a@mail.example', message: 'Hi', submission_id: 'sub-1' };

  const first = await t.request('/api/leads', { method: 'POST', body: payload });
  const second = await t.request('/api/leads', { method: 'POST', body: payload });

  assert.equal(first.status, 201);
  assert.equal(second.status, 200);
  assert.equal(second.body.id, first.body.id);
  assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM leads').get().n, 1);
  assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM outbox').get().n, 1);
  assert.equal((await t.request('/api/stats')).body.leadsToday, 1);

  await t.close();
});

test('concurrent duplicate submission_id is idempotent', async () => {
  const t = await startTestServer();
  const payload = { name: 'A', email: 'a@mail.example', message: 'Hi', submission_id: 'sub-concurrent' };

  const [r1, r2] = await Promise.all([
    t.request('/api/leads', { method: 'POST', body: payload }),
    t.request('/api/leads', { method: 'POST', body: payload }),
  ]);

  assert.deepEqual([r1.status, r2.status].sort(), [200, 201]);
  assert.ok(r1.body.id > 0);
  assert.equal(r1.body.id, r2.body.id);
  assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM leads').get().n, 1);
  assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM outbox').get().n, 1);
  assert.equal((await t.request('/api/stats')).body.leadsToday, 1);

  await t.close();
});

test('distinct submission_ids and missing submission_ids create separate leads', async () => {
  const t = await startTestServer();

  const r1 = await t.request('/api/leads', {
    method: 'POST',
    body: { name: 'A', email: 'a@mail.example', message: 'Hi', submission_id: 'sub-a' },
  });
  const r2 = await t.request('/api/leads', {
    method: 'POST',
    body: { name: 'B', email: 'b@mail.example', message: 'Hi', submission_id: 'sub-b' },
  });
  const r3 = await t.request('/api/leads', {
    method: 'POST',
    body: { name: 'C', email: 'c@mail.example', message: 'Hi' },
  });
  const r4 = await t.request('/api/leads', {
    method: 'POST',
    body: { name: 'D', email: 'd@mail.example', message: 'Hi' },
  });

  assert.equal(new Set([r1.body.id, r2.body.id, r3.body.id, r4.body.id]).size, 4);
  assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM leads').get().n, 4);
  assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM outbox').get().n, 4);

  await t.close();
});

test('email failure does not lose the inserted lead', async () => {
  const db = openDb(':memory:');
  migrate(db);
  let mailerCalls = 0;
  const app = createApp({
    db,
    mailer: {
      async send() {
        mailerCalls += 1;
        throw new Error('SMTP down');
      },
    },
  });
  const server = await new Promise((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const payload = JSON.stringify({ name: 'A', email: 'a@mail.example', message: 'Hi', submission_id: 'sub-fail' });

  const res = await fetch(`${base}/api/leads`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: payload,
  });

  assert.equal(res.status, 500);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM leads').get().n, 1);

  const retry = await fetch(`${base}/api/leads`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: payload,
  });
  const retryBody = await retry.json();
  const saved = db.prepare('SELECT id FROM leads WHERE submission_id = ?').get('sub-fail');

  assert.equal(retry.status, 200);
  assert.equal(retryBody.id, saved.id);
  assert.equal(mailerCalls, 1);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM leads').get().n, 1);

  await new Promise((r) => server.close(r));
  db.close();
});

test('digest includes leads across the full IST day without gaps or overlaps', async () => {
  const day1DigestClock = () => new Date('2026-12-24T09:00:00+05:30'); // covers 2026-12-23 IST
  const day2DigestClock = () => new Date('2026-12-25T09:00:00+05:30'); // covers 2026-12-24 IST

  const t = await startTestServer({ clock: day1DigestClock });
  const insert = t.db.prepare('INSERT INTO leads (name, email, message, created_at) VALUES (?, ?, ?, ?)');

  insert.run('At Start', 'start@mail.example', 'Hi', new Date('2026-12-23T00:00:00.000+05:30').toISOString());
  insert.run('Before Midnight', 'before@mail.example', 'Hi', new Date('2026-12-23T23:59:00.000+05:30').toISOString());
  insert.run('At End', 'end@mail.example', 'Hi', new Date('2026-12-23T23:59:59.999+05:30').toISOString());
  insert.run('After Midnight', 'after@mail.example', 'Hi', new Date('2026-12-24T00:01:00.000+05:30').toISOString());

  const d1 = await t.request('/api/internal/digest', { method: 'POST' });
  assert.equal(d1.status, 200);
  assert.equal(d1.body.date, '2026-12-23');
  assert.deepEqual(
    d1.body.leads.map((l) => l.name),
    ['At Start', 'Before Midnight', 'At End'],
  );

  const w1 = digestWindow(day1DigestClock());
  const w2 = digestWindow(day2DigestClock());
  assert.equal(w2.start.getTime() - w1.end.getTime(), 1);

  const d2 = await runDigest(t.db, { async send() {} }, day2DigestClock());
  assert.equal(d2.date, '2026-12-24');
  assert.deepEqual(
    d2.leads.map((l) => l.name),
    ['After Midnight'],
  );

  await t.close();
});

test('GET /api/leads returns owner_name and notes_count in a constant number of queries', async () => {
  const t = await startTestServer();
  addUser(t.db, { id: 1, role: 'admin', team: 'sales' });
  addUser(t.db, { id: 2, role: 'member', team: 'sales' });

  const insertLead = t.db.prepare(
    'INSERT INTO leads (name, email, message, team, owner_id) VALUES (?, ?, ?, ?, ?)',
  );
  const insertNote = t.db.prepare('INSERT INTO notes (lead_id, author_id, body, content) VALUES (?, ?, ?, ?)');

  const l1 = Number(insertLead.run('Lead 1', 'l1@mail.example', 'Hi', 'sales', 2).lastInsertRowid);
  const l2 = Number(insertLead.run('Lead 2', 'l2@mail.example', 'Hi', 'sales', null).lastInsertRowid);
  const l3 = Number(insertLead.run('Lead 3', 'l3@mail.example', 'Hi', 'sales', 2).lastInsertRowid);
  for (let i = 4; i <= 25; i++) {
    insertLead.run(`Lead ${i}`, `l${i}@mail.example`, 'Hi', 'sales', 2);
  }

  // 0 notes on l1, 1 note on l2, 3 notes on l3
  insertNote.run(l2, 1, 'Note 1', 'Note 1');
  insertNote.run(l3, 1, 'Note A', 'Note A');
  insertNote.run(l3, 1, 'Note B', 'Note B');
  insertNote.run(l3, 1, 'Note C', 'Note C');

  let prepareCalls = 0;
  const origPrepare = t.db.prepare.bind(t.db);
  t.db.prepare = (sql) => {
    prepareCalls += 1;
    return origPrepare(sql);
  };

  const res = await t.request('/api/leads', { userId: 1 });
  assert.equal(res.status, 200);
  assert.equal(res.body.length, 25);
  // 1 auth user lookup + 1 leads query = 2 queries regardless of 25 leads
  assert.equal(prepareCalls, 2);

  const byId = new Map(res.body.map((r) => [r.id, r]));
  assert.equal(byId.get(l1).owner_name, 'User 2');
  assert.equal(byId.get(l1).notes_count, 0);
  assert.equal(byId.get(l2).owner_name, null);
  assert.equal(byId.get(l2).notes_count, 1);
  assert.equal(byId.get(l3).owner_name, 'User 2');
  assert.equal(byId.get(l3).notes_count, 3);

  await t.close();
});

test('GET /api/stats counts today IST leads across instances and excludes previous IST day', async () => {
  const db = openDb(':memory:');
  migrate(db);
  const now = () => new Date('2026-12-24T10:00:00+05:30');

  const insert = db.prepare('INSERT INTO leads (name, email, message, created_at) VALUES (?, ?, ?, ?)');
  // Previous IST day (2026-12-23)
  insert.run('Yesterday', 'y@mail.example', 'Hi', new Date('2026-12-23T23:59:59.999+05:30').toISOString());
  // Today IST (2026-12-24)
  insert.run('Today Start', 't1@mail.example', 'Hi', new Date('2026-12-24T00:00:00.000+05:30').toISOString());
  insert.run('Today Mid', 't2@mail.example', 'Hi', new Date('2026-12-24T09:30:00.000+05:30').toISOString());

  // First app instance
  const app1 = createApp({ db, clock: now });
  const s1 = await new Promise((r) => {
    const srv = app1.listen(0, () => r(srv));
  });
  const res1 = await fetch(`http://127.0.0.1:${s1.address().port}/api/stats`).then((r) => r.json());
  assert.equal(res1.leadsToday, 2);

  // Second app instance sharing the same database
  const app2 = createApp({ db, clock: now });
  const s2 = await new Promise((r) => {
    const srv = app2.listen(0, () => r(srv));
  });
  const res2 = await fetch(`http://127.0.0.1:${s2.address().port}/api/stats`).then((r) => r.json());
  assert.equal(res2.leadsToday, 2);

  await new Promise((r) => s1.close(r));
  await new Promise((r) => s2.close(r));
  db.close();
});

test('GET /api/stats persists across separate SQLite connections to the same file', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lead-desk-test-'));
  const dbPath = join(dir, 'test.db');
  const now = () => new Date('2026-12-24T10:00:00+05:30');

  let db1;
  let db2;
  let s1;
  let s2;
  try {
    db1 = openDb(dbPath);
    migrate(db1);
    const insert = db1.prepare('INSERT INTO leads (name, email, message, created_at) VALUES (?, ?, ?, ?)');
    insert.run('Yesterday', 'y@mail.example', 'Hi', new Date('2026-12-23T23:59:59.999+05:30').toISOString());
    insert.run('Today 1', 't1@mail.example', 'Hi', new Date('2026-12-24T00:00:00.000+05:30').toISOString());
    insert.run('Today 2', 't2@mail.example', 'Hi', new Date('2026-12-24T09:30:00.000+05:30').toISOString());

    db2 = openDb(dbPath);
    const app1 = createApp({ db: db1, clock: now });
    const app2 = createApp({ db: db2, clock: now });

    s1 = await new Promise((r) => {
      const srv = app1.listen(0, () => r(srv));
    });
    s2 = await new Promise((r) => {
      const srv = app2.listen(0, () => r(srv));
    });

    const res1 = await fetch(`http://127.0.0.1:${s1.address().port}/api/stats`).then((r) => r.json());
    const res2 = await fetch(`http://127.0.0.1:${s2.address().port}/api/stats`).then((r) => r.json());

    assert.equal(res1.leadsToday, 2);
    assert.equal(res2.leadsToday, 2);
  } finally {
    if (s1) await new Promise((r) => s1.close(r));
    if (s2) await new Promise((r) => s2.close(r));
    if (db1) db1.close();
    if (db2) db2.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
