import { test } from 'node:test';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
import assert from 'node:assert/strict';
import fs from 'node:fs';
import ts from 'typescript';

function load(file, mocks = {}) {
  const code = ts.transpileModule(fs.readFileSync(file, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const loaded = { exports: {} };
  new Function('require', 'module', 'exports', code)((name) => name === 'server-only' ? {} : (name in mocks ? mocks[name] : require(name)), loaded, loaded.exports);
  return loaded.exports;
}

let gatewayCalls = [];
let gmailSent = [];
const mocks = {
  '@/lib/server/gmail': {
    gmailConfigured: () => true,
    missingGmailEnvVars: () => [],
    sendEmail: async (i) => { gmailSent.push(i); return { id: '1', thread_id: 't', to: i.to, subject: i.subject }; },
  },
  '@/lib/server/gateway-operations': {
    runGatewayOperation: async (input) => {
      gatewayCalls.push(input);
      if (input.operation === 'create_invoice') {
        return { status: 200, json: async () => ({ ok: true, preview: true, client: { id: 'c1', company_name: 'ACME' }, summary: { description: input.item_description || 'Servicios profesionales', tax_rate: `${input.tax_rate ?? 13}%`, due_date: input.due_date || '2026-12-30', currency: 'CAD' } }) };
      }
      return { status: 200, json: async () => ({ ok: true, operation: input.operation }) };
    },
  },
};
const w = load('lib/server/mcp-write.ts', mocks);

test('hash de factura cambia con cualquier dato', () => {
  const base = { clientId: 'c1', amount: 100, description: 'x', taxRate: 13, dueDate: '2026-12-30', currency: 'CAD', draft: false };
  const h = w.invoiceHash(base);
  assert.equal(h, w.invoiceHash({ ...base, currency: 'cad' }));
  for (const c of [{ clientId: 'c2' }, { amount: 101 }, { description: 'y' }, { taxRate: 0 }, { dueDate: '2027-01-01' }, { draft: true }]) assert.notEqual(h, w.invoiceHash({ ...base, ...c }));
});

test('invoice_confirm exige aprobación, hash y due_date antes de tocar el Hub', async () => {
  gatewayCalls = [];
  const a = { action: 'invoice_confirm', name: 'ACME', amount: 100, due_date: '2026-12-30' };
  await assert.rejects(w.runHub({ ...a, approval_hash: 'x' }), (e) => e.code === 'approval_required');
  await assert.rejects(w.runHub({ ...a, approved: 'true', approval_hash: 'x' }), (e) => e.code === 'approval_required');
  await assert.rejects(w.runHub({ ...a, approved: true }), (e) => e.code === 'approval_required');
  await assert.rejects(w.runHub({ action: 'invoice_confirm', name: 'ACME', amount: 100, approved: true, approval_hash: 'x' }), (e) => e.code === 'approval_required');
  assert.equal(gatewayCalls.length, 0);
});

test('invoice_confirm con hash correcto factura; con hash viejo da approval_mismatch', async () => {
  gatewayCalls = [];
  const a = { action: 'invoice_confirm', name: 'ACME', amount: 100, due_date: '2026-12-30', item_description: 'Web' };
  const prev = await w.runHub({ ...a, action: 'invoice_preview' });
  assert.ok(prev.approval_hash);
  await assert.rejects(w.runHub({ ...a, amount: 500, approved: true, approval_hash: prev.approval_hash }), (e) => e.code === 'approval_mismatch');
  assert.ok(!gatewayCalls.some((c) => c.operation === 'confirm_invoice'));
  const done = await w.runHub({ ...a, approved: true, approval_hash: prev.approval_hash });
  assert.equal(done.operation, 'confirm_invoice');
});

test('acciones desconocidas se rechazan y las válidas pasan al gateway', async () => {
  await assert.rejects(w.runHub({ action: 'delete_everything' }), (e) => e.code === 'invalid_action');
  const r = await w.runHub({ action: 'create_task', title: 'Llamar', evil: 'x' });
  assert.equal(r.operation, 'create_task');
  assert.ok(!('evil' in gatewayCalls.at(-1)));
});

test('send de correo exige aprobación y hash exacto', async () => {
  gmailSent = [];
  const m = { to: 'a@b.com', subject: 'Hola', body: 'Texto' };
  await assert.rejects(w.runEmail({ action: 'send', ...m }), (e) => e.code === 'approval_required');
  await assert.rejects(w.runEmail({ action: 'send', ...m, approved: true, approval_hash: 'malo' }), (e) => e.code === 'approval_mismatch');
  const p = await w.runEmail({ action: 'preview', ...m });
  assert.equal(gmailSent.length, 0);
  await assert.rejects(w.runEmail({ action: 'send', ...m, body: 'Otro', approved: true, approval_hash: p.approval_hash }), (e) => e.code === 'approval_mismatch');
  const r = await w.runEmail({ action: 'send', ...m, approved: true, approval_hash: p.approval_hash });
  assert.equal(r.ok, true);
  assert.equal(gmailSent.length, 1);
});
