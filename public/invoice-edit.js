let state = null;
let invoice = null;
let editingInvoiceEntryId = null;
const selectedEntryIds = new Set();
const noChargeEntryIds = new Set();

const $ = (id) => document.getElementById(id);
const money = new Intl.NumberFormat(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const fmtMoney = (value) => `$${money.format(Number(value || 0))}`;
const fmtHours = (ms) => `${(ms / 36e5).toFixed(2)}h`;
const toast = (msg) => { $('toast').textContent = msg; $('toast').hidden = false; setTimeout(() => $('toast').hidden = true, 2400); };
const escapeHtml = (value) => String(value ?? '').replace(/[&<>'"]/g, ch => ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', "'":'&#39;', '"':'&quot;' }[ch]));

async function api(path, options = {}) {
  const res = await fetch(path, {
    ...options,
    headers: { 'Content-Type': 'application/json', ...(options.headers || {}) }
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || 'Request failed');
  return data;
}

function invoiceId() {
  return new URLSearchParams(location.search).get('id') || '';
}

function toLocalInputValue(value) {
  const date = new Date(value);
  if (Number.isNaN(date.valueOf())) return '';
  date.setMinutes(date.getMinutes() - date.getTimezoneOffset());
  return date.toISOString().slice(0, 16);
}

function localInputToIso(value) {
  if (!value) return '';
  const date = new Date(value);
  return Number.isNaN(date.valueOf()) ? '' : date.toISOString();
}

function customerForEntry(entry) {
  const project = state.projects.find(p => p.id === entry.projectId);
  return project?.customerId || '';
}

function lineTemplate(item = {}) {
  return `<div class="manualLine">
    <label>Date <input class="manualLineDate" type="date" value="${escapeHtml(item.date || '')}" /></label>
    <label>Description <input class="manualLineDescription" placeholder="Consulting services" value="${escapeHtml(item.description || '')}" /></label>
    <label>Hours / Qty <input class="manualLineHours" type="number" min="0" step="0.01" placeholder="1" value="${item.hours ?? ''}" /></label>
    <label>Rate <input class="manualLineRate" type="number" min="0" step="0.01" placeholder="150" value="${item.rate ?? ''}" /></label>
    <button type="button" class="ghost subtle removeManualLine">Remove</button>
  </div>`;
}

function lineItems() {
  return [...document.querySelectorAll('#lineItems .manualLine')].map(line => ({
    date: line.querySelector('.manualLineDate')?.value || '',
    description: line.querySelector('.manualLineDescription')?.value || '',
    hours: Number(line.querySelector('.manualLineHours')?.value || 0),
    rate: Number(line.querySelector('.manualLineRate')?.value || 0)
  }));
}

function lineHours(lines) {
  return lines.reduce((sum, item) => sum + Number(item.hours || 0), 0);
}

function lineTotal(lines) {
  return lines.reduce((sum, item) => sum + Number(item.hours || 0) * Number(item.rate || 0), 0);
}

function invoiceEntryProjects() {
  return state.projects.filter(project => project.customerId === invoice.customerId && !project.archived);
}

function fillInvoiceEntryProjects(selectedId = '') {
  const projects = invoiceEntryProjects();
  $('invoiceEntryProject').innerHTML = '<option value="">Choose project</option>' + projects.map(project =>
    `<option value="${project.id}">${escapeHtml(project.displayName || project.projectPath?.join(' / ') || project.name)}</option>`
  ).join('');
  $('invoiceEntryProject').value = selectedId || projects[0]?.id || '';
}

function closeInvoiceEntryEditor() {
  editingInvoiceEntryId = null;
  $('invoiceEntryForm').hidden = true;
  $('invoiceEntryTitle').textContent = 'Add time entry';
  $('saveInvoiceEntry').textContent = 'Add to invoice';
}

function openInvoiceEntryEditor(entry = null) {
  editingInvoiceEntryId = entry?.id || null;
  fillInvoiceEntryProjects(entry?.projectId || '');
  $('invoiceEntryTitle').textContent = entry ? 'Edit time entry' : 'Add time entry';
  $('saveInvoiceEntry').textContent = entry ? 'Save entry changes' : 'Add to invoice';
  $('invoiceEntryStart').value = toLocalInputValue(entry?.startedAt || new Date());
  $('invoiceEntryEnd').value = entry ? toLocalInputValue(entry.endedAt) : '';
  $('invoiceEntryHours').value = entry ? (entry.durationMs / 36e5).toFixed(2) : '';
  $('invoiceEntryNotes').value = entry?.notes || '';
  $('invoiceEntryForm').hidden = false;
  $('invoiceEntryForm').scrollIntoView({ behavior: 'smooth', block: 'center' });
}

function captureInvoiceDraft() {
  return {
    companyName: $('companyName').value,
    logoUrl: $('logoUrl').value,
    companyAddress: $('companyAddress').value,
    dueDate: $('dueDate').value,
    notes: $('notes').value,
    hourlyRate: $('hourlyRate').value,
    lineItems: lineItems(),
    selectedEntryIds: [...selectedEntryIds],
    noChargeEntryIds: [...noChargeEntryIds]
  };
}

function restoreInvoiceDraft(draft, { addedEntryId = '', removedEntryId = '' } = {}) {
  $('companyName').value = draft.companyName;
  $('logoUrl').value = draft.logoUrl;
  $('companyAddress').value = draft.companyAddress;
  $('dueDate').value = draft.dueDate;
  $('notes').value = draft.notes;
  $('hourlyRate').value = draft.hourlyRate;
  $('lineItems').innerHTML = draft.lineItems.length ? draft.lineItems.map(item => lineTemplate(item)).join('') : lineTemplate();
  selectedEntryIds.clear();
  noChargeEntryIds.clear();
  draft.selectedEntryIds.forEach(entryId => selectedEntryIds.add(entryId));
  draft.noChargeEntryIds.forEach(entryId => noChargeEntryIds.add(entryId));
  if (addedEntryId) selectedEntryIds.add(addedEntryId);
  if (removedEntryId) {
    selectedEntryIds.delete(removedEntryId);
    noChargeEntryIds.delete(removedEntryId);
  }
  renderEntries();
  updateTotal();
}

async function reloadAfterEntryMutation(changes = {}) {
  const draft = captureInvoiceDraft();
  state = await api('/api/state');
  invoice = state.invoices.find(item => item.id === invoice.id);
  if (!invoice) throw new Error('Invoice not found');
  render();
  restoreInvoiceDraft(draft, changes);
  closeInvoiceEntryEditor();
}

function eligibleEntries() {
  if (invoice.type === 'manual') return [];
  return state.entries
    .filter(entry => customerForEntry(entry) === invoice.customerId && (!entry.billed || selectedEntryIds.has(entry.id)))
    .sort((a, b) => String(b.startedAt).localeCompare(String(a.startedAt)));
}

function renderEntries() {
  if (invoice.type === 'manual') {
    $('entriesPanel').hidden = true;
    return;
  }
  $('entriesPanel').hidden = false;
  for (const id of [...noChargeEntryIds]) {
    if (!selectedEntryIds.has(id)) noChargeEntryIds.delete(id);
  }
  const entries = eligibleEntries();
  $('entryList').innerHTML = entries.length ? entries.map(entry => {
    const attachedToInvoice = entry.invoiceId === invoice.id;
    return `
    <article class="entry selectable ${selectedEntryIds.has(entry.id) ? 'selected' : ''}">
      <input type="checkbox" data-entry-id="${entry.id}" ${selectedEntryIds.has(entry.id) ? 'checked' : ''} aria-label="Keep entry on invoice" />
      <div>
        <strong>${escapeHtml(entry.customerName)} / ${escapeHtml(entry.projectDisplayName || entry.projectName)}</strong>
        <div class="entryMeta">${new Date(entry.startedAt).toLocaleString()} · ${fmtHours(entry.durationMs)} · ${selectedEntryIds.has(entry.id) ? 'On invoice' : 'Unbilled'}</div>
        ${entry.notes ? `<div class="entryNotes">${escapeHtml(entry.notes)}</div>` : ''}
      </div>
      <div class="invoiceEntryControls">
        <label class="includedToggle">
          <input type="checkbox" data-no-charge-id="${entry.id}" ${noChargeEntryIds.has(entry.id) ? 'checked' : ''} ${selectedEntryIds.has(entry.id) ? '' : 'disabled'} />
          Included / no charge
        </label>
        ${attachedToInvoice ? `<div class="entryActions">
          <button type="button" class="ghost subtle" data-edit-invoice-entry="${entry.id}">Edit</button>
          <button type="button" class="ghost subtle dangerText" data-remove-invoice-entry="${entry.id}">Remove</button>
        </div>` : ''}
      </div>
    </article>`;
  }).join('') : '<p class="muted">No eligible time entries for this customer.</p>';
}

function updateTotal() {
  const lines = lineItems();
  const selected = state.entries.filter(entry => selectedEntryIds.has(entry.id));
  const shownHours = lineHours(lines) + selected.reduce((sum, entry) => sum + entry.durationMs, 0) / 36e5;
  const billableMs = invoice.type === 'manual' ? 0 : selected.reduce((sum, entry) => noChargeEntryIds.has(entry.id) ? sum : sum + entry.durationMs, 0);
  const billableHours = lineHours(lines) + billableMs / 36e5;
  const amount = lineTotal(lines) + (billableMs / 36e5) * Number($('hourlyRate').value || 0);
  $('totalPreview').textContent = `${shownHours.toFixed(2)}h shown · ${billableHours.toFixed(2)}h charged · ${fmtMoney(amount)}`;
}

function render() {
  $('invoiceTitle').textContent = invoice.number;
  $('invoiceMeta').textContent = `${invoice.customerName} · ${invoice.status === 'paid' ? 'Paid' : 'Unpaid'}`;
  $('openInvoice').href = `/api/invoices/${invoice.id}.html`;
  $('pdfInvoice').href = `/api/invoices/${invoice.id}.pdf`;
  $('companyName').value = invoice.companyName || state.company?.companyName || '';
  $('logoUrl').value = invoice.logoUrl || state.company?.logoUrl || '';
  $('companyAddress').value = invoice.companyAddress || state.company?.companyAddress || '';
  $('dueDate').value = invoice.dueDate || '';
  $('notes').value = invoice.notes || '';
  $('hourlyRate').value = Number(invoice.hourlyRate || 0) || '';
  $('rateField').hidden = invoice.type === 'manual';
  $('lineItems').innerHTML = (invoice.lineItems || []).length
    ? invoice.lineItems.map(item => lineTemplate(item)).join('')
    : lineTemplate();
  renderEntries();
  updateTotal();
}

async function load() {
  const id = invoiceId();
  if (!id) throw new Error('Missing invoice id');
  state = await api('/api/state');
  invoice = state.invoices.find(item => item.id === id);
  if (!invoice) throw new Error('Invoice not found');
  selectedEntryIds.clear();
  noChargeEntryIds.clear();
  (invoice.entryIds || []).forEach(entryId => selectedEntryIds.add(entryId));
  (invoice.noChargeEntryIds || []).forEach(entryId => noChargeEntryIds.add(entryId));
  render();
  closeInvoiceEntryEditor();
}

$('addLine').addEventListener('click', () => {
  $('lineItems').insertAdjacentHTML('beforeend', lineTemplate());
  updateTotal();
});

$('lineItems').addEventListener('input', updateTotal);
$('lineItems').addEventListener('click', (event) => {
  if (!event.target?.classList?.contains('removeManualLine')) return;
  const lines = document.querySelectorAll('#lineItems .manualLine');
  if (lines.length <= 1) return toast('Keep at least one line editor');
  event.target.closest('.manualLine')?.remove();
  updateTotal();
});

$('hourlyRate').addEventListener('input', updateTotal);

$('addInvoiceEntry').addEventListener('click', () => openInvoiceEntryEditor());
$('cancelInvoiceEntry').addEventListener('click', closeInvoiceEntryEditor);

function syncInvoiceEntryEndFromHours() {
  const startedAt = new Date($('invoiceEntryStart').value);
  const hours = Number($('invoiceEntryHours').value || 0);
  if (Number.isNaN(startedAt.valueOf()) || hours <= 0) return;
  $('invoiceEntryEnd').value = toLocalInputValue(new Date(startedAt.getTime() + hours * 36e5));
}

function syncInvoiceEntryHoursFromTimes() {
  const startedAt = new Date($('invoiceEntryStart').value);
  const endedAt = new Date($('invoiceEntryEnd').value);
  if (Number.isNaN(startedAt.valueOf()) || Number.isNaN(endedAt.valueOf()) || endedAt <= startedAt) return;
  $('invoiceEntryHours').value = ((endedAt - startedAt) / 36e5).toFixed(2);
}

$('invoiceEntryHours').addEventListener('input', syncInvoiceEntryEndFromHours);
$('invoiceEntryStart').addEventListener('change', syncInvoiceEntryEndFromHours);
$('invoiceEntryEnd').addEventListener('change', syncInvoiceEntryHoursFromTimes);

$('invoiceEntryForm').addEventListener('submit', async (event) => {
  event.preventDefault();
  try {
    if (!$('invoiceEntryProject').value) return toast('Choose a project');
    if (!$('invoiceEntryStart').value) return toast('Choose a start time');
    if (!$('invoiceEntryEnd').value && !Number($('invoiceEntryHours').value || 0)) return toast('Choose an end time or enter hours');
    const body = JSON.stringify({
      projectId: $('invoiceEntryProject').value,
      startedAt: localInputToIso($('invoiceEntryStart').value),
      endedAt: localInputToIso($('invoiceEntryEnd').value),
      hours: $('invoiceEntryHours').value,
      notes: $('invoiceEntryNotes').value
    });
    const path = editingInvoiceEntryId
      ? `/api/invoices/${invoice.id}/entries/${editingInvoiceEntryId}`
      : `/api/invoices/${invoice.id}/entries`;
    const isEditing = Boolean(editingInvoiceEntryId);
    const result = await api(path, { method: isEditing ? 'PATCH' : 'POST', body });
    await reloadAfterEntryMutation({ addedEntryId: isEditing ? '' : result.entry.id });
    toast(isEditing ? 'Time entry updated' : 'Time entry added to invoice');
  } catch (err) {
    toast(err.message || 'Could not save time entry');
  }
});

$('entryList').addEventListener('change', (event) => {
  const entryId = event.target?.dataset?.entryId;
  const noChargeId = event.target?.dataset?.noChargeId;
  if (entryId) {
    if (event.target.checked) selectedEntryIds.add(entryId); else {
      selectedEntryIds.delete(entryId);
      noChargeEntryIds.delete(entryId);
    }
  } else if (noChargeId) {
    if (event.target.checked) noChargeEntryIds.add(noChargeId); else noChargeEntryIds.delete(noChargeId);
  } else {
    return;
  }
  renderEntries();
  updateTotal();
});

$('entryList').addEventListener('click', async (event) => {
  const editId = event.target?.dataset?.editInvoiceEntry;
  if (editId) {
    const entry = state.entries.find(item => item.id === editId && item.invoiceId === invoice.id);
    return entry ? openInvoiceEntryEditor(entry) : toast('Time entry not found');
  }
  const removeId = event.target?.dataset?.removeInvoiceEntry;
  if (!removeId) return;
  const entry = state.entries.find(item => item.id === removeId && item.invoiceId === invoice.id);
  if (!entry) return toast('Time entry not found');
  if (!confirm('Remove this time entry from the invoice? It will remain saved as unbilled time.')) return;
  try {
    await api(`/api/invoices/${invoice.id}/entries/${entry.id}`, { method: 'DELETE' });
    await reloadAfterEntryMutation({ removedEntryId: entry.id });
    toast('Time entry removed from invoice');
  } catch (err) {
    toast(err.message || 'Could not remove time entry');
  }
});

$('saveInvoice').addEventListener('click', async () => {
  try {
    await api(`/api/invoices/${invoice.id}`, {
      method: 'PATCH',
      body: JSON.stringify({
        companyName: $('companyName').value,
        logoUrl: $('logoUrl').value,
        companyAddress: $('companyAddress').value,
        dueDate: $('dueDate').value,
        notes: $('notes').value,
        hourlyRate: invoice.type === 'manual' ? undefined : $('hourlyRate').value,
        lineItems: lineItems(),
        entryIds: invoice.type === 'manual' ? undefined : [...selectedEntryIds],
        noChargeEntryIds: invoice.type === 'manual' ? undefined : [...noChargeEntryIds]
      })
    });
    location.href = '/#invoices';
  } catch (err) {
    toast(err.message || 'Could not save invoice');
  }
});

load().catch(err => toast(err.message));
