import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { startTestServer, addUser } from './helpers.js';
import { openDb, migrate } from '../server/db.js';
import { createApp } from '../server/app.js';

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
