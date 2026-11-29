import { test } from 'node:test';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
import assert from 'node:assert/strict';
import fs from 'node:fs';
import ts from 'typescript';
function load(file, mocks = {}) {
  const code = ts.transpileModule(fs.readFileSync(file, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const loaded = { exports: {} };
  new Function('require', 'module', 'exports', code)((name) => name === 'server-only' ? {} : mocks[name] || require(name), loaded, loaded.exports);
  return loaded.exports;
}
const { reconcileInvoices } = load('lib/server/connectors.ts', { './twilio-whatsapp': {}, './whatsapp-inbox': {} });
const NOW = new Date('2026-11-29T12:00:00Z');
const paid = (invoice_id, amount) => ({ invoice_id, amount, currency: 'cad', source: 'checkout_session', stripe_id: 'cs_' + invoice_id, paid_at: null });

test('pagada en Stripe pero abierta en el Hub se marca para corregir', () => {
  const r = reconcileInvoices([{ id: 'a', status: 'sent', total_amount: 10000, due_date: '2026-12-31' }], [paid('a', 100)], NOW);
  assert.equal(r.stripe_paid_hub_open.length, 1);
  assert.equal(r.amount_mismatch.length, 0);
});

test('pagada en ambos lados no genera alertas', () => {
  const r = reconcileInvoices([{ id: 'a', status: 'paid', total_amount: 10000, due_date: '2026-01-01' }], [paid('a', 100)], NOW);
  assert.deepEqual([r.stripe_paid_hub_open.length, r.amount_mismatch.length, r.overdue_unpaid.length], [0, 0, 0]);
});

test('monto distinto entre Hub y Stripe se reporta', () => {
  const r = reconcileInvoices([{ id: 'a', status: 'paid', total_amount: 10000, due_date: null }], [paid('a', 90)], NOW);
  assert.equal(r.amount_mismatch.length, 1);
});

test('vencida sin pago aparece; borrador, cancelada y no vencida no', () => {
  const r = reconcileInvoices([
    { id: 'v', status: 'sent', total_amount: 5000, due_date: '2026-11-01' },
    { id: 'd', status: 'draft', total_amount: 5000, due_date: '2026-11-01' },
    { id: 'c', status: 'cancelled', total_amount: 5000, due_date: '2026-11-01' },
    { id: 'f', status: 'sent', total_amount: 5000, due_date: '2026-12-15' },
  ], [], NOW);
  assert.deepEqual(r.overdue_unpaid.map((x) => x.invoice_id), ['v']);
});

test('una factura pagada en Stripe no cuenta como vencida', () => {
  const r = reconcileInvoices([{ id: 'v', status: 'sent', total_amount: 5000, due_date: '2026-11-01' }], [paid('v', 50)], NOW);
  assert.equal(r.overdue_unpaid.length, 0);
});

test('pago de Stripe con invoice_id fuera de la ventana del Hub se lista aparte', () => {
  const r = reconcileInvoices([], [paid('zzz', 10)], NOW);
  assert.equal(r.stripe_paid_not_in_hub_window.length, 1);
});
