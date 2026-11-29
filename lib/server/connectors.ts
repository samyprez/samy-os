import "server-only";

import { missingTwilioEnvVars, probeTwilioAuth, twilioSenderMode } from "./twilio-whatsapp";
import { twilioTrafficEvidence } from "./whatsapp-inbox";

/**
 * Connector registry for providers the Samy OS bridge did not cover before.
 * Every probe is read-only: no message, charge, post or change is created.
 *
 * States never collapse into each other:
 *   not_implemented  no code path in this bridge
 *   not_configured   code exists, env vars missing
 *   configured       env vars present, provider not yet contacted / failed
 *   authenticated    provider accepted the credentials
 *   read_verified    a real read returned data
 * Sending/receiving evidence is reported separately, never inferred.
 */

export type ConnectorReport = {
  provider: string;
  account?: string;
  state: "not_implemented" | "not_configured" | "configured" | "authenticated" | "read_verified" | "auth_failed";
  configured: boolean;
  authenticated: boolean | null;
  read_tested: boolean;
  write_tested: false;
  missing_env?: string[];
  detail?: Record<string, unknown>;
  error?: string;
};

const env = (name: string) => process.env[name]?.trim() || "";
const missing = (names: string[]) => names.filter((n) => !env(n));

async function getJson(url: string, headers: Record<string, string>) {
  const res = await fetch(url, { headers, cache: "no-store", signal: AbortSignal.timeout(10_000) });
  const body = await res.json().catch(() => null);
  return { status: res.status, ok: res.ok, body };
}

/* --------------------------------------------------------- WhatsApp ------ */

export async function whatsappTwilioReport() {
  const missingEnv = missingTwilioEnvVars();
  const configured = missingEnv.length === 0;
  const auth = configured ? await probeTwilioAuth() : null;
  let evidence: Awaited<ReturnType<typeof twilioTrafficEvidence>> | null = null;
  let evidenceError: string | null = null;
  try {
    evidence = await twilioTrafficEvidence();
  } catch {
    evidenceError = "No se pudo leer whatsapp_messages (¿migración 004 aplicada?)";
  }
  return {
    provider: "whatsapp_twilio",
    configuration: { ok: configured, missing_env: missingEnv, sender_mode: twilioSenderMode(), webhook_url_set: Boolean(env("TWILIO_WEBHOOK_URL")) },
    authentication: auth
      ? auth.authenticated
        ? { ok: true, account_status: auth.account_status, account_type: auth.account_type }
        : { ok: false, error: auth.error, http_status: auth.http_status }
      : { ok: null, error: "not_configured" },
    // Proven only by Twilio's delivery receipt arriving on the signed webhook.
    sending: { verified: Boolean(evidence?.last_delivered_at), last_delivered_at: evidence?.last_delivered_at ?? null, last_accepted_at: evidence?.last_accepted_at ?? null },
    receiving: { verified: Boolean(evidence?.last_inbound_at), last_inbound_at: evidence?.last_inbound_at ?? null },
    evidence_error: evidenceError,
    capabilities: {
      individual_chats: "Sí: entrantes por webhook y salientes. Texto libre solo dentro de 24 h desde el último mensaje del contacto; fuera, plantilla aprobada (ContentSid).",
      group_chats: "No: la API de WhatsApp Business (Twilio) no lee ni escribe grupos de WhatsApp.",
      personal_history: "No: solo se ve lo que llega al número de Twilio después de configurar el webhook.",
      start_conversation: "Solo con plantilla aprobada; en Sandbox, solo con números que hicieron join.",
    },
  };
}

/* ----------------------------------------------------------- Stripe ------ */

export function stripeMode() {
  const key = env("STRIPE_SECRET_KEY");
  if (!key) return null;
  return /_live_/.test(key) ? "live" : /_test_/.test(key) ? "test" : "unknown";
}

export async function stripeReport(): Promise<ConnectorReport> {
  const key = env("STRIPE_SECRET_KEY");
  if (!key) return { provider: "stripe", state: "not_configured", configured: false, authenticated: null, read_tested: false, write_tested: false, missing_env: ["STRIPE_SECRET_KEY"] };
  try {
    const r = await getJson("https://api.stripe.com/v1/payment_intents?limit=1", { Authorization: `Bearer ${key}` });
    if (r.status === 401) return { provider: "stripe", state: "auth_failed", configured: true, authenticated: false, read_tested: false, write_tested: false, detail: { mode: stripeMode() } };
    if (!r.ok) return { provider: "stripe", state: "authenticated", configured: true, authenticated: true, read_tested: false, write_tested: false, detail: { mode: stripeMode(), http_status: r.status }, error: "La clave no tiene permiso de lectura de PaymentIntents." };
    return { provider: "stripe", state: "read_verified", configured: true, authenticated: true, read_tested: true, write_tested: false, detail: { mode: stripeMode(), restricted_key: key.startsWith("rk_") } };
  } catch {
    return { provider: "stripe", state: "configured", configured: true, authenticated: null, read_tested: false, write_tested: false, error: "Stripe no respondió." };
  }
}

/** Read-only: recent PaymentIntents, minimal fields, no card or customer PII. */
export async function listStripePayments(limit = 10) {
  const key = env("STRIPE_SECRET_KEY");
  if (!key) throw new Error("Stripe no está configurado (STRIPE_SECRET_KEY)");
  const r = await getJson(`https://api.stripe.com/v1/payment_intents?limit=${Math.min(Math.max(limit, 1), 25)}`, { Authorization: `Bearer ${key}` });
  if (!r.ok) throw new Error(`Stripe HTTP ${r.status}`);
  const rows = (r.body?.data ?? []) as Array<Record<string, unknown>>;
  return {
    mode: stripeMode(),
    payments: rows.map((p) => ({
      id: p.id,
      amount: typeof p.amount === "number" ? p.amount / 100 : null,
      amount_received: typeof p.amount_received === "number" ? p.amount_received / 100 : null,
      currency: p.currency,
      status: p.status,
      description: p.description ?? null,
      customer: p.customer ?? null,
      livemode: p.livemode,
      created: typeof p.created === "number" ? new Date(p.created * 1000).toISOString() : null,
    })),
  };
}

/* ---------------------------------------- Stripe: lecturas ampliadas ------ */
// Solo GET. Los links de pago y las facturas se crean en el Hub (create_invoice
// ya genera el link con metadata.invoice_id); aquí no se duplica esa lógica.

async function stripeGet(path: string) {
  const key = env("STRIPE_SECRET_KEY");
  if (!key) throw new Error("Stripe no está configurado (STRIPE_SECRET_KEY)");
  // La cuenta usa la API 2019-05-16, que no admite /search: solo esas llamadas
  // fijan una versión posterior; el resto sigue con la versión de la cuenta.
  const headers: Record<string, string> = { Authorization: `Bearer ${key}` };
  if (path.includes("/search")) headers["Stripe-Version"] = "2020-08-27";
  const r = await getJson(`https://api.stripe.com/v1/${path}`, headers);
  if (r.status === 401 || r.status === 403) throw new Error(`Stripe: la clave no tiene permiso de lectura para ${path.split("?")[0]}`);
  if (!r.ok) {
    const detail = (r.body as { error?: { message?: string } } | null)?.error?.message;
    throw new Error(`Stripe HTTP ${r.status}${detail ? `: ${String(detail).slice(0, 200)}` : ""}`);
  }
  return (r.body?.data ?? []) as Array<Record<string, unknown>>;
}

const cents = (n: unknown) => (typeof n === "number" ? n / 100 : null);
const stamp = (n: unknown) => (typeof n === "number" ? new Date(n * 1000).toISOString() : null);
const lim = (n: number, max = 25) => Math.min(Math.max(Math.trunc(n) || 10, 1), max);

function paymentRow(p: Record<string, unknown>) {
  return {
    id: p.id,
    amount: cents(p.amount),
    amount_received: cents(p.amount_received),
    currency: p.currency,
    status: p.status,
    description: p.description ?? null,
    customer: p.customer ?? null,
    invoice_id: (p.metadata as Record<string, string> | undefined)?.invoice_id ?? null,
    livemode: p.livemode,
    created: stamp(p.created),
  };
}

/** Pagos filtrados por cliente (email o nombre) y/o estado. */
export async function searchStripePayments(opts: { query?: string; status?: string; limit?: number } = {}) {
  const limit = lim(opts.limit ?? 10);
  const q = opts.query?.trim();
  let customers: Array<Record<string, unknown>> = [];
  let rows: Array<Record<string, unknown>> = [];
  if (q) {
    const term = q.replace(/'/g, "");
    const search = term.includes("@") ? `email:'${term}'` : `name~'${term}'`;
    customers = await stripeGet(`customers/search?limit=3&query=${encodeURIComponent(search)}`);
    for (const c of customers) rows.push(...(await stripeGet(`payment_intents?limit=${limit}&customer=${encodeURIComponent(String(c.id))}`)));
  } else {
    rows = await stripeGet(`payment_intents?limit=${limit}`);
  }
  const wanted = opts.status?.trim();
  if (wanted) rows = rows.filter((p) => p.status === wanted);
  rows.sort((a, b) => Number(b.created ?? 0) - Number(a.created ?? 0));
  return {
    mode: stripeMode(),
    matched_customers: customers.map((c) => ({ id: c.id, name: c.name ?? null, email: c.email ?? null })),
    payments: rows.slice(0, limit).map(paymentRow),
  };
}

/** Cobros que Stripe rechazó, con el motivo. Sin datos de tarjeta. */
export async function listStripeFailedCharges(limit = 10) {
  const rows = await stripeGet("charges?limit=50");
  return {
    mode: stripeMode(),
    failed: rows
      .filter((c) => c.status === "failed")
      .slice(0, lim(limit))
      .map((c) => ({ id: c.id, amount: cents(c.amount), currency: c.currency, failure_code: c.failure_code ?? null, failure_message: c.failure_message ?? null, customer: c.customer ?? null, created: stamp(c.created) })),
  };
}

export async function listStripeRefunds(limit = 10) {
  const rows = await stripeGet(`refunds?limit=${lim(limit)}`);
  return {
    mode: stripeMode(),
    refunds: rows.map((r) => ({ id: r.id, amount: cents(r.amount), currency: r.currency, status: r.status, reason: r.reason ?? null, payment_intent: r.payment_intent ?? null, created: stamp(r.created) })),
  };
}

export type PaidRecord = { invoice_id: string; amount: number | null; currency: string | null; source: "checkout_session" | "payment_intent" | "stripe_invoice"; stripe_id: string; paid_at: string | null };
type HubInvoiceRow = { id: string; client_name?: string | null; status?: string | null; total_amount?: number | string | null; currency?: string | null; due_date?: string | null; wave_view_url?: string | null };

/**
 * Cruza facturas del Hub con pagos de Stripe por metadata.invoice_id. Función
 * pura (sin red) para poder probarla. Un correo o un estado "sent" nunca se
 * toma como cobro: solo un pago de Stripe con ese invoice_id.
 */
export function reconcileInvoices(invoices: HubInvoiceRow[], paid: PaidRecord[], now = new Date()) {
  const byInvoice = new Map<string, PaidRecord>();
  for (const p of paid) if (!byInvoice.has(p.invoice_id)) byInvoice.set(p.invoice_id, p);
  const ids = new Set(invoices.map((i) => i.id));
  const closed = new Set(["paid", "draft", "cancelled", "canceled", "void"]);
  const today = now.toISOString().slice(0, 10);
  const stripe_paid_hub_open: unknown[] = [];
  const amount_mismatch: unknown[] = [];
  const overdue_unpaid: unknown[] = [];
  for (const inv of invoices) {
    const status = String(inv.status ?? "").toLowerCase();
    const hit = byInvoice.get(inv.id);
    // El Hub guarda total_amount en centavos; Stripe aquí ya viene en dólares.
    const total = inv.total_amount === null || inv.total_amount === undefined ? null : Number(inv.total_amount) / 100;
    const row = { invoice_id: inv.id, client: inv.client_name ?? null, hub_status: inv.status ?? null, hub_total: total, due_date: inv.due_date ?? null, legacy_wave: Boolean(inv.wave_view_url) };
    if (hit && status !== "paid") stripe_paid_hub_open.push({ ...row, stripe: hit });
    if (hit && total !== null && hit.amount !== null && Math.abs(hit.amount - total) > 0.01) amount_mismatch.push({ ...row, stripe: hit });
    if (!hit && !closed.has(status) && inv.due_date && inv.due_date < today) overdue_unpaid.push(row);
  }
  const stripe_paid_not_in_hub_window = paid.filter((p) => !ids.has(p.invoice_id));
  return { stripe_paid_hub_open, amount_mismatch, overdue_unpaid, stripe_paid_not_in_hub_window };
}

/** Pagos Stripe con metadata.invoice_id (sesiones de Checkout y PaymentIntents). */
export async function listStripePaidInvoices(): Promise<{ paid: PaidRecord[]; unreadable: string[] }> {
  // El Hub liga el pago de dos maneras: Invoices de Stripe (metadata.invoice_id
  // en la factura) y links de pago (metadata en la sesión). Cada fuente se lee
  // por separado: si la clave restringida no cubre una, se dice cuál faltó en
  // vez de fallar entero o, peor, dar un cruce incompleto sin avisar.
  const sources = ["checkout/sessions?limit=100", "payment_intents?limit=100", "invoices?status=paid&limit=100"] as const;
  const settled = await Promise.allSettled(sources.map((s) => stripeGet(s)));
  const unreadable = sources.filter((_, i) => settled[i].status === "rejected").map((s) => s.split("?")[0]);
  const [sessions, intents, stripeInvoices] = settled.map((r) => (r.status === "fulfilled" ? r.value : []));
  const out: PaidRecord[] = [];
  for (const inv of stripeInvoices) {
    const id = (inv.metadata as Record<string, string> | undefined)?.invoice_id;
    if (id && inv.status === "paid") out.push({ invoice_id: id, amount: cents(inv.amount_paid), currency: (inv.currency as string) ?? null, source: "stripe_invoice", stripe_id: String(inv.id), paid_at: stamp((inv.status_transitions as Record<string, unknown> | undefined)?.paid_at ?? inv.created) });
  }
  for (const s of sessions) {
    const id = (s.metadata as Record<string, string> | undefined)?.invoice_id;
    if (id && s.payment_status === "paid") out.push({ invoice_id: id, amount: cents(s.amount_total), currency: (s.currency as string) ?? null, source: "checkout_session", stripe_id: String(s.id), paid_at: stamp(s.created) });
  }
  for (const p of intents) {
    const id = (p.metadata as Record<string, string> | undefined)?.invoice_id;
    if (id && p.status === "succeeded") out.push({ invoice_id: id, amount: cents(p.amount_received), currency: (p.currency as string) ?? null, source: "payment_intent", stripe_id: String(p.id), paid_at: stamp(p.created) });
  }
  return { paid: out, unreadable };
}

/* -------------------------------------------------------- Hostinger ------ */

/** Two accounts, each with its own API token and the sites it hosts. */
async function hostingerReport(n: 1 | 2): Promise<ConnectorReport> {
  const tokenVar = `HOSTINGER_API_TOKEN_${n}`;
  const label = env(`HOSTINGER_ACCOUNT_${n}_LABEL`) || `cuenta ${n}`;
  const sites = env(`HOSTINGER_ACCOUNT_${n}_SITES`).split(",").map((s) => s.trim()).filter(Boolean);
  const base = { provider: `hostinger_${n}`, account: label };
  const token = env(tokenVar);
  if (!token) return { ...base, state: "not_configured", configured: false, authenticated: null, read_tested: false, write_tested: false, missing_env: [tokenVar, `HOSTINGER_ACCOUNT_${n}_LABEL`, `HOSTINGER_ACCOUNT_${n}_SITES`] };
  try {
    // Domains portfolio: read-only, works for any plan that has domains.
    const r = await getJson("https://developers.hostinger.com/api/domains/v1/portfolio", { Authorization: `Bearer ${token}` });
    if (r.status === 401) return { ...base, state: "auth_failed", configured: true, authenticated: false, read_tested: false, write_tested: false };
    if (!r.ok) return { ...base, state: "configured", configured: true, authenticated: null, read_tested: false, write_tested: false, error: `Hostinger HTTP ${r.status}` };
    const domains = (Array.isArray(r.body) ? r.body : []).map((d: Record<string, unknown>) => String(d.domain ?? "")).filter(Boolean);
    return {
      ...base, state: "read_verified", configured: true, authenticated: true, read_tested: true, write_tested: false,
      detail: { domains_in_account: domains.length, expected_sites: sites, expected_sites_missing: sites.filter((s) => !domains.includes(s)) },
    };
  } catch {
    return { ...base, state: "configured", configured: true, authenticated: null, read_tested: false, write_tested: false, error: "Hostinger no respondió." };
  }
}

/* -------------------------------------------------------- WordPress ------ */

/** WP_SITES=alias1,alias2 and per alias WP_<ALIAS>_URL / _USER / _APP_PASSWORD. */
async function wordpressReports(): Promise<ConnectorReport[]> {
  const aliases = env("WP_SITES").split(",").map((s) => s.trim()).filter(Boolean);
  if (!aliases.length) return [{ provider: "wordpress", state: "not_configured", configured: false, authenticated: null, read_tested: false, write_tested: false, missing_env: ["WP_SITES", "WP_<ALIAS>_URL", "WP_<ALIAS>_USER", "WP_<ALIAS>_APP_PASSWORD"] }];
  return Promise.all(aliases.map(async (alias): Promise<ConnectorReport> => {
    const key = alias.toUpperCase().replace(/[^A-Z0-9]/g, "_");
    const names = [`WP_${key}_URL`, `WP_${key}_USER`, `WP_${key}_APP_PASSWORD`];
    const miss = missing(names);
    const base = { provider: "wordpress", account: alias };
    if (miss.length) return { ...base, state: "not_configured", configured: false, authenticated: null, read_tested: false, write_tested: false, missing_env: miss };
    try {
      const url = env(names[0]).replace(/\/+$/, "");
      const auth = Buffer.from(`${env(names[1])}:${env(names[2])}`).toString("base64");
      const r = await getJson(`${url}/wp-json/wp/v2/users/me?context=edit`, { Authorization: `Basic ${auth}` });
      if (r.status === 401 || r.status === 403) return { ...base, state: "auth_failed", configured: true, authenticated: false, read_tested: false, write_tested: false };
      if (!r.ok) return { ...base, state: "configured", configured: true, authenticated: null, read_tested: false, write_tested: false, error: `WordPress HTTP ${r.status}` };
      const caps = (r.body?.capabilities ?? {}) as Record<string, boolean>;
      return { ...base, state: "read_verified", configured: true, authenticated: true, read_tested: true, write_tested: false, detail: { site: new URL(url).host, can_publish_posts: Boolean(caps.publish_posts), roles: r.body?.roles ?? [] } };
    } catch {
      return { ...base, state: "configured", configured: true, authenticated: null, read_tested: false, write_tested: false, error: "WordPress no respondió." };
    }
  }));
}

/* ----------------------------------------------- not yet implemented ----- */

function notImplemented(provider: string, needs: string[], note: string): ConnectorReport {
  return { provider, state: "not_implemented", configured: missing(needs).length === 0, authenticated: null, read_tested: false, write_tested: false, missing_env: missing(needs), detail: { note } };
}

export async function connectorRegistry() {
  const [stripe, h1, h2, wp] = await Promise.all([stripeReport(), hostingerReport(1), hostingerReport(2), wordpressReports()]);
  return [
    stripe, h1, h2, ...wp,
    notImplemented("metricool", ["METRICOOL_USER_TOKEN", "METRICOOL_USER_ID", "METRICOOL_BLOG_ID"], "Requiere plan con API de Metricool; sin código de lectura todavía."),
    notImplemented("google_ads", ["GOOGLE_ADS_DEVELOPER_TOKEN", "GOOGLE_ADS_LOGIN_CUSTOMER_ID", "GOOGLE_ADS_REFRESH_TOKEN"], "Requiere developer token aprobado y OAuth con scope adwords; el refresh token actual de Gmail/Calendar no lo incluye."),
  ];
}
