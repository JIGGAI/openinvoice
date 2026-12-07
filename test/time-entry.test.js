import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

async function startServer(dataDir) {
  const child = spawn(process.execPath, ['server.js'], {
    cwd: path.resolve(import.meta.dirname, '..'),
    env: { ...process.env, PORT: '0', DATA_DIR: dataDir },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  const port = await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('Server did not start')), 5000);
    child.once('error', reject);
    child.stdout.on('data', chunk => {
      const match = String(chunk).match(/localhost:(\d+)/);
      if (!match) return;
      clearTimeout(timeout);
      resolve(Number(match[1]));
    });
  });
  return { child, baseUrl: `http://127.0.0.1:${port}` };
}

async function request(baseUrl, route, options = {}) {
  const response = await fetch(`${baseUrl}${route}`, {
    ...options,
    headers: { 'Content-Type': 'application/json', ...(options.headers || {}) }
  });
  const body = await response.json();
  return { response, body };
}

async function createProject(baseUrl) {
  const customer = await request(baseUrl, '/api/customers', {
    method: 'POST', body: JSON.stringify({ name: 'One-time Customer' })
  });
  return request(baseUrl, '/api/projects', {
    method: 'POST', body: JSON.stringify({ customerId: customer.body.id, name: 'One-time Project' })
  });
}

test('creates a one-time entry from start time and hours', async t => {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'time-entry-'));
  const { child, baseUrl } = await startServer(dataDir);
  t.after(() => child.kill('SIGTERM'));
  const project = await createProject(baseUrl);

  const result = await request(baseUrl, '/api/entries', {
    method: 'POST',
    body: JSON.stringify({
      projectId: project.body.id,
      startedAt: '2026-11-17T14:00:00.000Z',
      hours: 1.5,
      notes: 'One-off customer work'
    })
  });

  assert.equal(result.response.status, 201);
  assert.equal(result.body.startedAt, '2026-11-17T14:00:00.000Z');
  assert.equal(result.body.endedAt, '2026-11-17T15:30:00.000Z');
  assert.equal(result.body.durationMs, 1.5 * 36e5);
  assert.equal(result.body.notes, 'One-off customer work');
});

test('rejects a one-time entry without an end time or positive hours', async t => {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'time-entry-validation-'));
  const { child, baseUrl } = await startServer(dataDir);
  t.after(() => child.kill('SIGTERM'));
  const project = await createProject(baseUrl);

  const result = await request(baseUrl, '/api/entries', {
    method: 'POST',
    body: JSON.stringify({
      projectId: project.body.id,
      startedAt: '2026-11-17T14:00:00.000Z',
      hours: 0
    })
  });

  assert.equal(result.response.status, 400);
  assert.match(result.body.error, /end time or positive hours/i);
});

test('serves the add time entry action and one-time entry form', async t => {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'time-entry-ui-'));
  const { child, baseUrl } = await startServer(dataDir);
  t.after(() => child.kill('SIGTERM'));

  const response = await fetch(baseUrl);
  const html = await response.text();

  assert.equal(response.status, 200);
  assert.match(html, /id="addEntryBtn"[^>]*>Add time entry</);
  assert.match(html, /id="manualTitle">Add a one-time entry</);
  assert.match(html, /id="manualHours"/);
});
