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

async function createCustomerProject(baseUrl, name) {
  const customer = await request(baseUrl, '/api/customers', {
    method: 'POST',
    body: JSON.stringify({ name })
  });
  const project = await request(baseUrl, '/api/projects', {
    method: 'POST',
    body: JSON.stringify({ customerId: customer.body.id, name: `${name} Project` })
  });
  return { customer: customer.body, project: project.body };
}

async function createEntry(baseUrl, projectId, startedAt, hours = 1) {
  return request(baseUrl, '/api/entries', {
    method: 'POST',
    body: JSON.stringify({ projectId, startedAt, hours, notes: 'Initial work' })
  });
}

async function createInvoice(baseUrl, entryId, hourlyRate = 100) {
  return request(baseUrl, '/api/invoices', {
    method: 'POST',
    body: JSON.stringify({ entryIds: [entryId], hourlyRate })
  });
}

test('adds, updates, and removes time entries from an invoice', async t => {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'invoice-time-entries-'));
  const { child, baseUrl } = await startServer(dataDir);
  t.after(() => child.kill('SIGTERM'));

  const primary = await createCustomerProject(baseUrl, 'Primary Customer');
  const other = await createCustomerProject(baseUrl, 'Other Customer');
  const original = await createEntry(baseUrl, primary.project.id, '2026-12-01T14:00:00.000Z');
  const invoiceResult = await createInvoice(baseUrl, original.body.id);
  const invoiceId = invoiceResult.body.id;

  const added = await request(baseUrl, `/api/invoices/${invoiceId}/entries`, {
    method: 'POST',
    body: JSON.stringify({
      projectId: primary.project.id,
      startedAt: '2026-12-02T14:00:00.000Z',
      hours: 2,
      notes: 'Added from invoice'
    })
  });
  assert.equal(added.response.status, 201);
  assert.equal(added.body.entry.invoiceId, invoiceId);
  assert.equal(added.body.entry.durationMs, 2 * 36e5);
  assert.equal(added.body.invoice.totalHours, 3);
  assert.equal(added.body.invoice.totalAmount, 300);

  const updated = await request(baseUrl, `/api/invoices/${invoiceId}/entries/${added.body.entry.id}`, {
    method: 'PATCH',
    body: JSON.stringify({
      projectId: primary.project.id,
      startedAt: '2026-12-02T14:00:00.000Z',
      hours: 3,
      notes: 'Corrected invoice work'
    })
  });
  assert.equal(updated.response.status, 200);
  assert.equal(updated.body.entry.durationMs, 3 * 36e5);
  assert.equal(updated.body.entry.notes, 'Corrected invoice work');
  assert.equal(updated.body.invoice.totalAmount, 400);

  const wrongCustomer = await request(baseUrl, `/api/invoices/${invoiceId}/entries/${added.body.entry.id}`, {
    method: 'PATCH',
    body: JSON.stringify({ projectId: other.project.id, hours: 3 })
  });
  assert.equal(wrongCustomer.response.status, 400);
  assert.match(wrongCustomer.body.error, /invoice customer/i);

  const genericEdit = await request(baseUrl, `/api/entries/${added.body.entry.id}`, {
    method: 'PATCH',
    body: JSON.stringify({ projectId: primary.project.id, hours: 4 })
  });
  assert.equal(genericEdit.response.status, 409);
  assert.match(genericEdit.body.error, /from their invoice/i);

  const removed = await request(baseUrl, `/api/invoices/${invoiceId}/entries/${original.body.id}`, {
    method: 'DELETE'
  });
  assert.equal(removed.response.status, 200);
  assert.equal(removed.body.entry.billed, false);
  assert.equal(removed.body.entry.invoiceId, undefined);
  assert.deepEqual(removed.body.invoice.entryIds, [added.body.entry.id]);
  assert.equal(removed.body.invoice.totalAmount, 300);

  const deleteBilled = await request(baseUrl, `/api/entries/${added.body.entry.id}`, { method: 'DELETE' });
  assert.equal(deleteBilled.response.status, 409);
  assert.match(deleteBilled.body.error, /from their invoice/i);

  const removeLast = await request(baseUrl, `/api/invoices/${invoiceId}/entries/${added.body.entry.id}`, {
    method: 'DELETE'
  });
  assert.equal(removeLast.response.status, 400);
  assert.match(removeLast.body.error, /at least one time entry or line item/i);
});

test('entry changes reconcile a paid invoice against recorded payments', async t => {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'invoice-time-payment-'));
  const { child, baseUrl } = await startServer(dataDir);
  t.after(() => child.kill('SIGTERM'));

  const primary = await createCustomerProject(baseUrl, 'Paid Customer');
  const original = await createEntry(baseUrl, primary.project.id, '2026-12-01T14:00:00.000Z');
  const invoice = await createInvoice(baseUrl, original.body.id);
  await request(baseUrl, `/api/invoices/${invoice.body.id}/payments`, {
    method: 'POST',
    body: JSON.stringify({ amount: 100, date: '2026-12-02' })
  });

  const added = await request(baseUrl, `/api/invoices/${invoice.body.id}/entries`, {
    method: 'POST',
    body: JSON.stringify({
      projectId: primary.project.id,
      startedAt: '2026-12-03T14:00:00.000Z',
      hours: 1
    })
  });
  assert.equal(added.body.invoice.totalAmount, 200);
  assert.equal(added.body.invoice.amountPaid, 100);
  assert.equal(added.body.invoice.balanceDue, 100);
  assert.equal(added.body.invoice.status, 'partial');
  assert.equal(added.body.entry.paidAt, undefined);

  const restoredPaidTotal = await request(baseUrl, `/api/invoices/${invoice.body.id}/entries/${added.body.entry.id}`, {
    method: 'DELETE'
  });
  assert.equal(restoredPaidTotal.response.status, 200);
  assert.equal(restoredPaidTotal.body.invoice.status, 'paid');
  assert.equal(restoredPaidTotal.body.invoice.balanceDue, 0);

  const belowPayments = await request(baseUrl, `/api/invoices/${invoice.body.id}/entries/${original.body.id}`, {
    method: 'PATCH',
    body: JSON.stringify({
      projectId: primary.project.id,
      startedAt: '2026-12-01T14:00:00.000Z',
      hours: 0.5
    })
  });
  assert.equal(belowPayments.response.status, 400);
  assert.match(belowPayments.body.error, /below recorded payments/i);
});

test('serves invoice time-entry management controls', async t => {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'invoice-time-entry-ui-'));
  const { child, baseUrl } = await startServer(dataDir);
  t.after(() => child.kill('SIGTERM'));

  const htmlResponse = await fetch(`${baseUrl}/invoice-edit.html`);
  const html = await htmlResponse.text();
  const scriptResponse = await fetch(`${baseUrl}/invoice-edit.js`);
  const script = await scriptResponse.text();

  assert.equal(htmlResponse.status, 200);
  assert.match(html, /id="addInvoiceEntry"[^>]*>Add time entry</);
  assert.match(html, /id="invoiceEntryForm"/);
  assert.match(html, /id="invoiceEntryHours"/);
  assert.match(script, /data-edit-invoice-entry/);
  assert.match(script, /data-remove-invoice-entry/);
  assert.match(script, /\/api\/invoices\/\$\{invoice\.id\}\/entries/);
});
