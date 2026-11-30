import { test } from 'node:test';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
import assert from 'node:assert/strict';
import fs from 'node:fs';
import ts from 'typescript';
function load(file) {
  const code = ts.transpileModule(fs.readFileSync(file, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const loaded = { exports: {} };
  new Function('require', 'module', 'exports', code)((name) => name === 'server-only' ? {} : require(name), loaded, loaded.exports);
  return loaded.exports;
}
process.env.ASSISTANT_API_KEY = 'assistant-key-for-tests';
process.env.NOTIFICATION_API_KEY = 'weak-notification-key';
const o = load('lib/server/mcp-oauth.ts');
const { createHash } = require('node:crypto');
const verifier = 'v'.repeat(50);
const challenge = createHash('sha256').update(verifier).digest('base64url');
const token = (read, write) => o.redeemCode(o.issueCode('cid', 'https://x/cb', challenge, read, write), 'cid', 'https://x/cb', verifier);

test('token de avisos no lee ni escribe', () => {
  const t = token(false, false);
  assert.ok(o.accessTokenValid(t)); assert.equal(o.accessTokenCanRead(t), false); assert.equal(o.accessTokenCanWrite(t), false);
});
test('token de lectura lee pero no escribe', () => {
  const t = token(true, false);
  assert.ok(o.accessTokenCanRead(t)); assert.equal(o.accessTokenCanWrite(t), false);
});
test('token de escritura puede leer y escribir', () => {
  const t = token(false, true);
  assert.ok(o.accessTokenValid(t)); assert.ok(o.accessTokenCanRead(t)); assert.ok(o.accessTokenCanWrite(t));
});
test('con la clave de avisos no se puede falsificar un token de escritura', () => {
  const real = token(false, true);
  const [body] = real.split('.');
  const { createHmac } = require('node:crypto');
  const forged = body + '.' + createHmac('sha256', 'weak-notification-key').update(body).digest('base64url');
  assert.equal(o.accessTokenCanWrite(forged), false);
  assert.equal(o.accessTokenValid(forged), false);
});
