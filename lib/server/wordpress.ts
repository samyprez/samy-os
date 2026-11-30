import "server-only";
import { createHash } from "node:crypto";

/**
 * Publicar en WordPress desde Samy OS, con tres niveles:
 *  - leer (list / preview)                         → libre
 *  - crear borrador, subir imagen, borrar borrador → escritura interna reversible
 *  - publish / unpublish                            → solo con aprobación explícita
 *
 * La aprobación es sin estado: approval_hash cubre sitio + id + título +
 * contenido + slug + imagen destacada + fecha de modificación. Si alguien
 * edita el borrador después de que Samy lo aprobó, el hash deja de coincidir
 * y hay que pedir aprobación otra vez.
 */

export class WpError extends Error {
  constructor(message: string, public status = 400, public code = "wp_error", public hint?: string) {
    super(message);
  }
}

type WpSite = { alias: string; url: string; auth: string };
type Json = Record<string, any>;

function envv(name: string) { return (process.env[name] ?? "").trim(); }

export function resolveSite(alias?: unknown): WpSite {
  const aliases = envv("WP_SITES").split(",").map((s) => s.trim()).filter(Boolean);
  if (!aliases.length) throw new WpError("WordPress no está configurado (falta WP_SITES).", 503, "not_configured");
  const wanted = typeof alias === "string" && alias.trim() ? alias.trim().toLowerCase() : aliases[0].toLowerCase();
  const found = aliases.find((a) => a.toLowerCase() === wanted);
  if (!found) throw new WpError(`Sitio desconocido: ${wanted}`, 400, "unknown_site", `Sitios configurados: ${aliases.join(", ")}`);
  const key = found.toUpperCase().replace(/[^A-Z0-9]/g, "_");
  const url = envv(`WP_${key}_URL`).replace(/\/+$/, "");
  const user = envv(`WP_${key}_USER`);
  const pass = envv(`WP_${key}_APP_PASSWORD`);
  if (!url || !user || !pass) throw new WpError(`Faltan variables WP_${key}_* en Vercel.`, 503, "not_configured");
  return { alias: found, url, auth: Buffer.from(`${user}:${pass}`).toString("base64") };
}

async function wp(site: WpSite, path: string, init: { method?: string; json?: unknown; body?: Buffer; headers?: Record<string, string> } = {}) {
  const headers: Record<string, string> = { Authorization: `Basic ${site.auth}`, Accept: "application/json", ...(init.headers ?? {}) };
  let body: BodyInit | undefined;
  if (init.json !== undefined) { headers["Content-Type"] = "application/json"; body = JSON.stringify(init.json); }
  else if (init.body) body = new Uint8Array(init.body);
  let res: Response;
  try {
    res = await fetch(`${site.url}/wp-json/wp/v2${path}`, { method: init.method ?? "GET", headers, body, cache: "no-store", signal: AbortSignal.timeout(25000) });
  } catch {
    throw new WpError("WordPress no respondió a tiempo.", 502, "wp_unreachable");
  }
  const body2 = (await res.json().catch(() => null)) as Json | null;
  if (res.status === 401 || res.status === 403) throw new WpError("WordPress rechazó las credenciales o el usuario no tiene permiso para esta acción.", 502, "wp_forbidden", body2?.code ? String(body2.code) : undefined);
  if (!res.ok) throw new WpError(`WordPress respondió ${res.status}: ${String(body2?.message ?? "error").slice(0, 200)}`, 502, "wp_error");
  return body2 as Json;
}

const typePath = (t: unknown) => (t === "page" ? "pages" : "posts");
const stripTags = (s: string) => s.replace(/<[^>]*>/g, " ").replace(/&nbsp;/g, " ").replace(/\s+/g, " ").trim();

/** Hash que Samy aprueba. Cambia si cambia cualquier cosa visible del artículo. */
export function approvalHashFor(site: string, post: Json) {
  const parts = [site, post.id, post.title?.raw ?? post.title ?? "", post.content?.raw ?? post.content ?? "", post.slug ?? "", post.featured_media ?? 0, post.modified_gmt ?? post.modified ?? ""];
  return createHash("sha256").update(parts.join("\u0000")).digest("hex").slice(0, 16);
}

/** Revisión SEO básica. No sustituye a un plugin SEO: amazingsolutions.ca no tiene ninguno. */
export function seoChecks(post: { title: string; content: string; excerpt: string; slug: string; featured_media: number }) {
  const issues: string[] = [];
  const words = stripTags(post.content).split(" ").filter(Boolean).length;
  if (!post.title) issues.push("Falta el título.");
  else if (post.title.length > 60) issues.push(`El título tiene ${post.title.length} caracteres; en Google se corta pasado ~60.`);
  const ex = stripTags(post.excerpt);
  if (!ex) issues.push("Falta el extracto (se usa como descripción para buscadores y redes).");
  else if (ex.length < 70 || ex.length > 160) issues.push(`El extracto tiene ${ex.length} caracteres; lo ideal es 70–160.`);
  if (!post.slug) issues.push("Falta el slug.");
  else if (post.slug.length > 75) issues.push("El slug es largo; mejor <75 caracteres.");
  if (/<h1[\s>]/i.test(post.content)) issues.push("El contenido trae un <h1>; el título del tema ya es el H1.");
  if (!/<h2[\s>]/i.test(post.content) && words > 300) issues.push("Artículo largo sin subtítulos <h2>.");
  const imgs = post.content.match(/<img\b[^>]*>/gi) ?? [];
  const noAlt = imgs.filter((i) => !/\balt\s*=\s*"[^"]+"/i.test(i)).length;
  if (noAlt) issues.push(`${noAlt} imagen(es) en el texto sin atributo alt.`);
  if (!post.featured_media) issues.push("No tiene imagen destacada.");
  if (words < 300) issues.push(`Solo ${words} palabras; para SEO suele convenir 300 o más.`);
  const internal = (post.content.match(/<a\b[^>]*href="(?:\/|https?:\/\/(?:www\.)?amazingsolutions\.ca)/gi) ?? []).length;
  return { words, internal_links: internal, issues, ok: issues.length === 0 };
}

/** Solo https a hosts públicos por nombre: evita que el servidor lea la red interna. */
export function assertSafeImageUrl(raw: unknown) {
  if (typeof raw !== "string") throw new WpError("featured_image_url inválida.", 400, "invalid_image");
  let u: URL;
  try { u = new URL(raw); } catch { throw new WpError("featured_image_url inválida.", 400, "invalid_image"); }
  const h = u.hostname.toLowerCase();
  const bad = u.protocol !== "https:" || !h.includes(".") || /^\d+(\.\d+){3}$/.test(h) || h.includes(":") || h === "localhost" || h.endsWith(".local") || h.endsWith(".internal") || u.username || u.password;
  if (bad) throw new WpError("La imagen debe ser una URL https pública con nombre de dominio.", 400, "invalid_image");
  return u;
}

async function uploadImage(site: WpSite, imageUrl: string, alt: string, title: string) {
  const u = assertSafeImageUrl(imageUrl);
  let res: Response;
  try { res = await fetch(u, { redirect: "error", signal: AbortSignal.timeout(20000) }); } catch { throw new WpError("No pude descargar la imagen.", 400, "image_download_failed"); }
  const type = (res.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
  if (!res.ok || !["image/jpeg", "image/png", "image/webp", "image/gif"].includes(type)) throw new WpError("La URL no devolvió una imagen JPEG/PNG/WebP/GIF.", 400, "invalid_image");
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > 8 * 1024 * 1024) throw new WpError("La imagen pesa más de 8 MB; comprímela primero.", 400, "image_too_large");
  const ext = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp", "image/gif": "gif" }[type];
  const base = (u.pathname.split("/").pop() || "imagen").replace(/\.[a-z0-9]+$/i, "").replace(/[^a-z0-9-]+/gi, "-").slice(0, 60) || "imagen";
  const media = await wp(site, "/media", { method: "POST", body: buf, headers: { "Content-Type": type, "Content-Disposition": `attachment; filename="${base}.${ext}"` } });
  await wp(site, `/media/${media.id}`, { method: "POST", json: { alt_text: alt, title } });
  return { id: media.id as number, url: media.source_url as string };
}

async function termIds(site: WpSite, kind: "categories" | "tags", names: unknown) {
  if (!Array.isArray(names) || !names.length) return { ids: [] as number[], unmatched: [] as string[] };
  const ids: number[] = []; const unmatched: string[] = [];
  for (const n of names.slice(0, 10)) {
    const name = String(n).trim();
    if (!name) continue;
    const found = (await wp(site, `/${kind}?per_page=100&search=${encodeURIComponent(name)}`)) as unknown as Json[];
    const hit = found.find((t) => String(t.name).toLowerCase() === name.toLowerCase());
    if (hit) ids.push(hit.id); else unmatched.push(name);
  }
  return { ids, unmatched };
}

const links = (site: WpSite, p: Json) => ({
  edit_url: `${site.url}/wp-admin/post.php?post=${p.id}&action=edit`,
  preview_url: p.status === "publish" ? p.link : `${site.url}/?p=${p.id}&preview=true`,
});

function summary(site: WpSite, p: Json) {
  const content = p.content?.raw ?? "";
  const plain = { title: p.title?.raw ?? "", content, excerpt: p.excerpt?.raw ?? "", slug: p.slug ?? "", featured_media: p.featured_media ?? 0 };
  return {
    site: site.alias, post_id: p.id, type: p.type, status: p.status, title: plain.title, slug: plain.slug, link: p.link,
    modified_gmt: p.modified_gmt, ...links(site, p), seo: seoChecks(plain), approval_hash: approvalHashFor(site.alias, p),
  };
}

export async function listWpContent(i: Json) {
  const site = resolveSite(i.site);
  const status = typeof i.status === "string" && i.status ? i.status : "any";
  const q = typeof i.query === "string" && i.query ? `&search=${encodeURIComponent(i.query)}` : "";
  const limit = Math.min(Math.max(Number(i.limit) || 10, 1), 25);
  const rows = (await wp(site, `/${typePath(i.post_type)}?context=edit&status=${encodeURIComponent(status)}&per_page=${limit}&orderby=modified${q}`)) as unknown as Json[];
  return { ok: true, site: site.alias, items: rows.map((p) => ({ post_id: p.id, status: p.status, title: p.title?.raw ?? "", slug: p.slug, link: p.link, modified_gmt: p.modified_gmt })) };
}

export async function previewWp(i: Json) {
  const site = resolveSite(i.site);
  if (!Number.isInteger(i.post_id)) throw new WpError("Falta post_id.", 400, "invalid_request");
  const p = await wp(site, `/${typePath(i.post_type)}/${i.post_id}?context=edit`);
  return { ok: true, ...summary(site, p), content_html: p.content?.raw ?? "" };
}

export async function createWpDraft(i: Json) {
  const site = resolveSite(i.site);
  const title = typeof i.title === "string" ? i.title.trim() : "";
  const content = typeof i.content === "string" ? i.content : "";
  if (!title || !content.trim()) throw new WpError("Se necesitan title y content.", 400, "invalid_request");
  if (i.featured_image_url && (typeof i.featured_image_alt !== "string" || !i.featured_image_alt.trim())) throw new WpError("Si hay imagen destacada hace falta featured_image_alt (texto alternativo).", 400, "alt_required");
  const body: Json = { title, content, status: "draft" };
  if (typeof i.excerpt === "string") body.excerpt = i.excerpt;
  if (typeof i.slug === "string" && i.slug.trim()) body.slug = i.slug.trim();
  const cats = await termIds(site, "categories", i.categories);
  const tags = await termIds(site, "tags", i.tags);
  if (cats.ids.length) body.categories = cats.ids;
  if (tags.ids.length) body.tags = tags.ids;
  let image: { id: number; url: string } | null = null;
  if (i.featured_image_url) { image = await uploadImage(site, String(i.featured_image_url), String(i.featured_image_alt).trim(), title); body.featured_media = image.id; }
  const p = await wp(site, `/${typePath(i.post_type)}?context=edit`, { method: "POST", json: body });
  return {
    ok: true, ...summary(site, p), featured_image: image, unmatched_categories: cats.unmatched, unmatched_tags: tags.unmatched,
    message: "Borrador creado. NO está publicado. Enséñale a Samy el enlace de vista previa y los avisos SEO; para publicar necesita aprobar explícitamente con publish y el approval_hash.",
  };
}

export async function publishWp(i: Json) {
  if (i.approved !== true) throw new WpError("Falta aprobación explícita (approved: true).", 400, "approval_required");
  if (!Number.isInteger(i.post_id) || typeof i.approval_hash !== "string") throw new WpError("Faltan post_id o approval_hash.", 400, "invalid_request");
  const site = resolveSite(i.site);
  const p = await wp(site, `/${typePath(i.post_type)}/${i.post_id}?context=edit`);
  if (p.status === "publish") throw new WpError("Ya está publicado.", 409, "already_published");
  if (approvalHashFor(site.alias, p) !== i.approval_hash) throw new WpError("El contenido cambió desde que Samy lo aprobó.", 409, "approval_mismatch", "Vuelve a pedir la vista previa con preview y su aprobación.");
  const done = await wp(site, `/${typePath(i.post_type)}/${i.post_id}?context=edit`, { method: "POST", json: { status: "publish" } });
  let live: number | null = null;
  try { live = (await fetch(done.link, { cache: "no-store", redirect: "follow", signal: AbortSignal.timeout(20000) })).status; } catch { live = null; }
  return { ok: true, ...summary(site, done), live_http_status: live, verified_live: live === 200, message: live === 200 ? `Publicado y verificado (HTTP 200): ${done.link}` : `Publicado en WordPress, pero la URL pública respondió ${live ?? "sin respuesta"}; revísala (puede ser caché).` };
}

export async function unpublishWp(i: Json) {
  if (i.approved !== true) throw new WpError("Falta aprobación explícita (approved: true).", 400, "approval_required");
  if (!Number.isInteger(i.post_id)) throw new WpError("Falta post_id.", 400, "invalid_request");
  const site = resolveSite(i.site);
  const done = await wp(site, `/${typePath(i.post_type)}/${i.post_id}?context=edit`, { method: "POST", json: { status: "draft" } });
  return { ok: true, ...summary(site, done), message: "Vuelto a borrador; ya no es público." };
}

export async function deleteWpDraft(i: Json) {
  if (!Number.isInteger(i.post_id)) throw new WpError("Falta post_id.", 400, "invalid_request");
  const site = resolveSite(i.site);
  const p = await wp(site, `/${typePath(i.post_type)}/${i.post_id}?context=edit`);
  if (p.status === "publish") throw new WpError("Solo se pueden borrar borradores; usa unpublish primero.", 409, "not_a_draft");
  await wp(site, `/${typePath(i.post_type)}/${i.post_id}`, { method: "DELETE" }); // a la papelera, no definitivo
  return { ok: true, site: site.alias, post_id: i.post_id, message: "Borrador enviado a la papelera de WordPress (recuperable)." };
}

/** Un solo despachador para la ruta REST y el servidor MCP. */
export async function runWordPress(i: Json) {
  switch (i.action) {
    case "list": return listWpContent(i);
    case "preview": return previewWp(i);
    case "create_draft": return createWpDraft(i);
    case "publish": return publishWp(i);
    case "unpublish": return unpublishWp(i);
    case "delete_draft": return deleteWpDraft(i);
    default: throw new WpError("action debe ser list, preview, create_draft, publish, unpublish o delete_draft", 400, "invalid_action");
  }
}
