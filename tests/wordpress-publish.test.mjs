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
const wpm = load('lib/server/wordpress.ts');
const { approvalHashFor, seoChecks, assertSafeImageUrl, publishWp, unpublishWp } = wpm;

const post = { id: 7, title: { raw: 'Hola' }, content: { raw: '<p>x</p>' }, slug: 'hola', featured_media: 3, modified_gmt: '2026-11-29T10:00:00' };

test('el hash cambia si cambia título, contenido, slug, imagen o fecha', () => {
  const h = approvalHashFor('amazing', post);
  assert.equal(h, approvalHashFor('amazing', { ...post }));
  for (const change of [{ title: { raw: 'Otro' } }, { content: { raw: '<p>y</p>' } }, { slug: 'otro' }, { featured_media: 4 }, { modified_gmt: '2026-11-29T10:01:00' }]) {
    assert.notEqual(h, approvalHashFor('amazing', { ...post, ...change }));
  }
  assert.notEqual(h, approvalHashFor('otro-sitio', post));
});

test('publish exige approved:true antes de tocar WordPress', async () => {
  await assert.rejects(publishWp({ post_id: 7, approval_hash: 'x' }), (e) => e.code === 'approval_required');
  await assert.rejects(publishWp({ post_id: 7, approval_hash: 'x', approved: 'true' }), (e) => e.code === 'approval_required');
  await assert.rejects(unpublishWp({ post_id: 7 }), (e) => e.code === 'approval_required');
});

test('seoChecks marca título largo, sin extracto, h1, imagen sin alt, sin destacada', () => {
  const r = seoChecks({ title: 'x'.repeat(70), content: '<h1>a</h1><img src="a.jpg"><p>poco</p>', excerpt: '', slug: 'ok', featured_media: 0 });
  assert.equal(r.ok, false);
  const text = r.issues.join(' | ');
  for (const needle of ['título tiene 70', 'extracto', '<h1>', 'sin atributo alt', 'imagen destacada']) assert.match(text, new RegExp(needle));
});

test('un artículo completo no genera avisos', () => {
  const content = '<h2>Tema</h2>' + '<p>' + 'palabra '.repeat(320) + '</p><a href="https://amazingsolutions.ca/servicios">s</a><img src="a.jpg" alt="Equipo trabajando">';
  const r = seoChecks({ title: 'Cómo crear tu sitio web en Toronto', content, excerpt: 'Guía práctica para negocios de Toronto que quieren su primer sitio web profesional, con costos y plazos reales.', slug: 'sitio-web-toronto', featured_media: 9 });
  assert.deepEqual(r.issues, []);
  assert.equal(r.internal_links, 1);
});

test('solo se descargan imágenes https públicas por nombre', () => {
  assert.doesNotThrow(() => assertSafeImageUrl('https://cdn.example.com/a.jpg'));
  for (const bad of ['http://cdn.example.com/a.jpg', 'https://127.0.0.1/a.jpg', 'https://localhost/a.jpg', 'https://10.0.0.5/a.jpg', 'https://[::1]/a.jpg', 'https://u:p@cdn.example.com/a.jpg', 'https://intranet/a.jpg', 'file:///etc/passwd', 'nada']) {
    assert.throws(() => assertSafeImageUrl(bad), (e) => e.code === 'invalid_image', bad);
  }
});
