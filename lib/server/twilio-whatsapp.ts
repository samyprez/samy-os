import "server-only";

/**
 * Twilio WhatsApp transport for the notification gateway.
 *
 * Twilio is the provider Samuel asked for because it works in both modes with
 * the same code: the Sandbox during development (each recipient joins once by
 * texting a code) and a registered WhatsApp Sender in production.
 *
 * Everything here is transport only — no validation, no formatting, no
 * recipient book. Those live in lib/server/notifications.ts so a second
 * provider can be swapped in without touching them.
 */

import { createHmac, timingSafeEqual } from "node:crypto";

const DEFAULT_API_BASE = "https://api.twilio.com";

export const TWILIO_ENV_VARS = ["TWILIO_ACCOUNT_SID", "TWILIO_AUTH_TOKEN"] as const;

export function missingTwilioEnvVars() {
  const missing = TWILIO_ENV_VARS.filter((name) => !process.env[name]?.trim());
  // Either a From number or a Messaging Service is enough to address a message.
  if (!process.env.TWILIO_WHATSAPP_FROM?.trim() && !process.env.TWILIO_MESSAGING_SERVICE_SID?.trim()) {
    missing.push("TWILIO_WHATSAPP_FROM" as (typeof TWILIO_ENV_VARS)[number]);
  }
  return missing as string[];
}

export function twilioConfigured() {
  return missingTwilioEnvVars().length === 0;
}

/** Twilio addresses WhatsApp endpoints as `whatsapp:+E164`. */
function channelAddress(e164: string) {
  const trimmed = e164.trim();
  return trimmed.startsWith("whatsapp:") ? trimmed : `whatsapp:${trimmed}`;
}

export type TwilioSendInput = {
  to: string;
  body?: string;
  /** Approved Content template, required outside the 24h service window. */
  contentSid?: string;
  contentVariables?: Record<string, string>;
};

export type TwilioSendResult = {
  sid: string;
  status: string;
  to: string;
  from: string | null;
};

export class TwilioSendError extends Error {
  code: number | null;
  httpStatus: number;
  hint: string | null;

  constructor(message: string, httpStatus: number, code: number | null, hint: string | null) {
    super(message);
    this.name = "TwilioSendError";
    this.httpStatus = httpStatus;
    this.code = code;
    this.hint = hint;
  }
}

/**
 * The Twilio error codes that actually mean "Samuel has to do something",
 * turned into a sentence he can act on instead of a number he has to look up.
 */
function hintForTwilioCode(code: number | null): string | null {
  switch (code) {
    // 63015 es el rechazo del Sandbox (destinatario no unido / join caducado),
    // no la ventana de 24h — confirmado en vivo el 28-nov-2026 (ver ESTADO.md).
    case 63015:
    case 63024:
      return "El destinatario no está unido al Sandbox de Twilio (el join caduca a las 72h): debe reenviar 'join <código>' al +1 415 523 8886 por WhatsApp.";
    case 63016:
      return "Fuera de la ventana de 24 horas de WhatsApp: hay que enviar una plantilla aprobada (content_sid) en vez de texto libre.";
    case 63007:
      return "TWILIO_WHATSAPP_FROM no es un remitente de WhatsApp válido en esta cuenta. En Sandbox suele ser +14155238886.";
    case 63018:
      return "Límite de envíos de Twilio alcanzado. Reintenta más tarde.";
    case 21610:
      return "El destinatario canceló la suscripción (respondió STOP). Debe volver a escribir para reactivarla.";
    case 21211:
    case 21614:
      return "Número de destino inválido para WhatsApp.";
    case 20003:
      return "Credenciales de Twilio rechazadas: revisa TWILIO_ACCOUNT_SID y TWILIO_AUTH_TOKEN.";
    default:
      return null;
  }
}

function required(name: string) {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Missing ${name}`);
  return value;
}

export async function sendTwilioWhatsApp(input: TwilioSendInput): Promise<TwilioSendResult> {
  const accountSid = required("TWILIO_ACCOUNT_SID");
  const authToken = required("TWILIO_AUTH_TOKEN");
  const from = process.env.TWILIO_WHATSAPP_FROM?.trim();
  const messagingServiceSid = process.env.TWILIO_MESSAGING_SERVICE_SID?.trim();
  if (!from && !messagingServiceSid) throw new Error("Missing TWILIO_WHATSAPP_FROM");

  const base = process.env.TWILIO_API_BASE_URL?.trim() || DEFAULT_API_BASE;

  const form = new URLSearchParams();
  form.set("To", channelAddress(input.to));
  if (messagingServiceSid) form.set("MessagingServiceSid", messagingServiceSid);
  else if (from) form.set("From", channelAddress(from));
  if (input.contentSid) {
    form.set("ContentSid", input.contentSid);
    if (input.contentVariables) form.set("ContentVariables", JSON.stringify(input.contentVariables));
  }
  if (input.body) form.set("Body", input.body);
  // Delivery receipts come back to the signed inbound webhook. Only set when
  // the public URL is known; otherwise Twilio simply sends no callbacks.
  const statusCallback = process.env.TWILIO_WEBHOOK_URL?.trim();
  if (statusCallback) form.set("StatusCallback", statusCallback);

  const res = await fetch(`${base}/2010-04-01/Accounts/${accountSid}/Messages.json`, {
    method: "POST",
    headers: {
      // Basic auth. The token never leaves this function and is never logged.
      Authorization: `Basic ${Buffer.from(`${accountSid}:${authToken}`).toString("base64")}`,
      // Declarar el charset es lo que recomienda Twilio y evita depender de
      // su valor por defecto. No arregla nada roto: se comprobo que los
      // acentos ya viajaban bien sin el, y que los rombos que se vieron en
      // las pruebas los causaba el cliente de prueba, no esta peticion.
      "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
    },
    body: form.toString(),
  });

  const text = await res.text();
  let parsed: Record<string, unknown> = {};
  try {
    parsed = text ? (JSON.parse(text) as Record<string, unknown>) : {};
  } catch {
    // Twilio answers JSON on every path we care about; a non-JSON body means
    // something in front of Twilio (a proxy, an outage page) answered instead.
  }

  if (!res.ok) {
    const code = typeof parsed.code === "number" ? parsed.code : null;
    const message =
      (typeof parsed.message === "string" && parsed.message) || text.slice(0, 300) || `Twilio HTTP ${res.status}`;
    throw new TwilioSendError(message, res.status, code, hintForTwilioCode(code));
  }

  const sid = typeof parsed.sid === "string" ? parsed.sid : "";
  if (!sid) throw new TwilioSendError("Twilio no devolvió un Message SID", 502, null, null);

  return {
    sid,
    status: typeof parsed.status === "string" ? parsed.status : "queued",
    to: typeof parsed.to === "string" ? parsed.to : channelAddress(input.to),
    from: typeof parsed.from === "string" ? parsed.from : (from ?? null),
  };
}

export type TwilioMessageStatus = {
  sid: string;
  status: string;
  errorCode: number | null;
  errorMessage: string | null;
};

/**
 * Estado real de un mensaje ya aceptado. Necesario porque el Sandbox rechaza
 * con 63015 SIN mandar StatusCallback: la única forma de enterarse en el
 * momento es preguntarle a Twilio por el SID.
 */
export async function fetchTwilioMessage(sid: string): Promise<TwilioMessageStatus> {
  const accountSid = required("TWILIO_ACCOUNT_SID");
  const authToken = required("TWILIO_AUTH_TOKEN");
  const base = process.env.TWILIO_API_BASE_URL?.trim() || DEFAULT_API_BASE;

  const res = await fetch(`${base}/2010-04-01/Accounts/${accountSid}/Messages/${encodeURIComponent(sid)}.json`, {
    headers: { Authorization: `Basic ${Buffer.from(`${accountSid}:${authToken}`).toString("base64")}` },
  });
  const parsed = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) {
    const message =
      (typeof parsed.message === "string" && parsed.message) || `Twilio HTTP ${res.status}`;
    throw new TwilioSendError(message, res.status, typeof parsed.code === "number" ? parsed.code : null, null);
  }
  return {
    sid,
    status: typeof parsed.status === "string" ? parsed.status : "unknown",
    errorCode: typeof parsed.error_code === "number" ? parsed.error_code : null,
    errorMessage: typeof parsed.error_message === "string" ? parsed.error_message : null,
  };
}

/* --------------------------------------------------------- webhook auth --- */

/**
 * Twilio signs every webhook: HMAC-SHA1 keyed with the Auth Token over the
 * full URL Twilio called, followed by each POST parameter name+value sorted by
 * name, base64-encoded, in the `X-Twilio-Signature` header.
 * https://www.twilio.com/docs/usage/webhooks/webhooks-security
 */
export function computeTwilioSignature(authToken: string, url: string, params: Record<string, string>) {
  const payload = Object.keys(params)
    .sort()
    .reduce((acc, key) => acc + key + params[key], url);
  return createHmac("sha1", authToken).update(Buffer.from(payload, "utf8")).digest("base64");
}

export function validateTwilioSignature(
  url: string,
  params: Record<string, string>,
  signatureHeader: string | null,
  authToken = process.env.TWILIO_AUTH_TOKEN?.trim() || "",
) {
  if (!authToken || !signatureHeader) return false;
  const expected = Buffer.from(computeTwilioSignature(authToken, url, params));
  const received = Buffer.from(signatureHeader.trim());
  return expected.length === received.length && timingSafeEqual(expected, received);
}

/* ------------------------------------------------------- diagnostics ------ */

/** Twilio's shared Sandbox sender. Only joined numbers can talk to it. */
export const TWILIO_SANDBOX_NUMBER = "+14155238886";

export function twilioSenderMode(): "sandbox" | "registered_sender" | "messaging_service" | "unknown" {
  if (process.env.TWILIO_MESSAGING_SERVICE_SID?.trim()) return "messaging_service";
  const from = (process.env.TWILIO_WHATSAPP_FROM || "").replace(/^whatsapp:/i, "").trim();
  if (!from) return "unknown";
  return from === TWILIO_SANDBOX_NUMBER ? "sandbox" : "registered_sender";
}

export type TwilioAuthProbe =
  | { authenticated: true; account_status: string | null; account_type: string | null }
  | { authenticated: false; http_status: number | null; error: string };

/**
 * Read-only: fetches the account resource. Proves the SID/token pair works
 * without creating a message. Never returns the token or the raw body.
 */
export async function probeTwilioAuth(): Promise<TwilioAuthProbe> {
  const accountSid = process.env.TWILIO_ACCOUNT_SID?.trim();
  const authToken = process.env.TWILIO_AUTH_TOKEN?.trim();
  if (!accountSid || !authToken) return { authenticated: false, http_status: null, error: "missing_credentials" };
  const base = process.env.TWILIO_API_BASE_URL?.trim() || DEFAULT_API_BASE;
  try {
    const res = await fetch(`${base}/2010-04-01/Accounts/${accountSid}.json`, {
      headers: { Authorization: `Basic ${Buffer.from(`${accountSid}:${authToken}`).toString("base64")}` },
      cache: "no-store",
    });
    if (!res.ok) return { authenticated: false, http_status: res.status, error: res.status === 401 ? "invalid_credentials" : "provider_error" };
    const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    return {
      authenticated: true,
      account_status: typeof body.status === "string" ? body.status : null,
      account_type: typeof body.type === "string" ? body.type : null,
    };
  } catch {
    return { authenticated: false, http_status: null, error: "unreachable" };
  }
}
