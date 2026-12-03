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

test('records partial and final payments on a pending invoice', async t => {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'invoice-payments-'));
  const { child, baseUrl } = await startServer(dataDir);
  t.after(() => {
    child.kill('SIGTERM');
  });

  const customerResult = await request(baseUrl, '/api/customers', {
    method: 'POST', body: JSON.stringify({ name: 'Test Customer' })
  });
  const invoiceResult = await request(baseUrl, '/api/invoices', {
    method: 'POST',
    body: JSON.stringify({
      type: 'manual',
      customerId: customerResult.body.id,
      lineItems: [{ description: 'Project', hours: 1, rate: 100 }]
    })
  });
  assert.equal(invoiceResult.body.balanceDue, 100);

  const partial = await request(baseUrl, `/api/invoices/${invoiceResult.body.id}/payments`, {
    method: 'POST', body: JSON.stringify({ amount: 40, date: '2026-09-30', method: 'ACH' })
  });
  assert.equal(partial.response.status, 201);
  assert.equal(partial.body.status, 'partial');
  assert.equal(partial.body.amountPaid, 40);
  assert.equal(partial.body.balanceDue, 60);
  assert.equal(partial.body.payments[0].method, 'ACH');

  const final = await request(baseUrl, `/api/invoices/${invoiceResult.body.id}/payments`, {
    method: 'POST', body: JSON.stringify({ amount: 60, date: '2026-10-01' })
  });
  assert.equal(final.body.status, 'paid');
  assert.equal(final.body.amountPaid, 100);
  assert.equal(final.body.balanceDue, 0);
  assert.ok(final.body.paidAt);
});

test('rejects overpayments', async t => {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'invoice-overpayment-'));
  const { child, baseUrl } = await startServer(dataDir);
  t.after(() => {
    child.kill('SIGTERM');
  });
  const customer = await request(baseUrl, '/api/customers', { method: 'POST', body: JSON.stringify({ name: 'Test' }) });
  const invoice = await request(baseUrl, '/api/invoices', {
    method: 'POST',
    body: JSON.stringify({ type: 'manual', customerId: customer.body.id, lineItems: [{ description: 'Work', hours: 1, rate: 50 }] })
  });
  const result = await request(baseUrl, `/api/invoices/${invoice.body.id}/payments`, {
    method: 'POST', body: JSON.stringify({ amount: 50.01 })
  });
  assert.equal(result.response.status, 400);
  assert.match(result.body.error, /cannot exceed/i);
});
