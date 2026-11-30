import "server-only";

import { createHash } from "node:crypto";
import { gmailConfigured, missingGmailEnvVars, sendEmail } from "@/lib/server/gmail";
import { runGatewayOperation, type GatewayInput, type Operation } from "@/lib/server/gateway-operations";

// Escrituras del MCP (nivel "write"). Reutilizan la misma lógica del gateway
// para que GPT, dashboard y MCP se comporten igual, y añaden aprobación sin
// estado: las acciones que facturan o envían correo exigen approved:true más
// el approval_hash de la vista previa. Si algo cambió, se rechaza.

type Json = Record<string, unknown>;

export class WriteError extends Error {
  constructor(message: string, public status = 400, public code = "bad_request", public hint?: string) {
    super(message);
  }
}

export const HUB_TOOL_NAME = "gestionar_hub";
export const EMAIL_TOOL_NAME = "enviar_correo";

const HUB_ACTIONS: Record<string, Operation> = {
  create_task: "create_task",
  complete_task: "complete_task",
  create_note: "create_note",
  create_client: "create_client",
  update_client: "update_client",
  create_project: "create_project",
  update_project: "update_project",
  add_project_note: "add_project_note",
  create_event: "create_event",
  delete_event: "delete_event",
};

const GATEWAY_FIELDS = [
  "title", "area", "priority", "due_date", "task_id", "query", "body", "related_to", "client_id", "name", "contact",
  "service", "status", "starts_at", "ends_at", "location", "description", "project", "progress_percent",
  "delivery_date", "note", "email", "phone", "website", "next_step", "notes",
] as const;

function hashOf(parts: unknown[]) {
  return createHash("sha256").update(parts.map((p) => String(p ?? "")).join("|")).digest("hex").slice(0, 16);
}

export function invoiceHash(p: { clientId: unknown; amount: unknown; description: unknown; taxRate: unknown; dueDate: unknown; currency: unknown; draft: unknown }) {
  return hashOf(["invoice", p.clientId, p.amount, p.description, p.taxRate, p.dueDate, String(p.currency).toLowerCase(), p.draft === true]);
}

export function emailHash(i: { to?: unknown; cc?: unknown; subject?: unknown; body?: unknown; reply_to_message_id?: unknown }) {
  return hashOf(["email", String(i.to ?? "").trim(), String(i.cc ?? "").trim(), String(i.subject ?? "").trim(), String(i.body ?? ""), String(i.reply_to_message_id ?? "").trim()]);
}

async function gateway(input: GatewayInput) {
  const res = await runGatewayOperation(input);
  const body = (await res.json()) as Json;
  return { status: res.status, body };
}

function gatewayInput(operation: Operation, args: Json): GatewayInput {
  const input: Json = { operation };
  for (const k of GATEWAY_FIELDS) if (args[k] !== undefined) input[k] = args[k];
  return input as GatewayInput;
}

function invoiceInput(operation: Operation, args: Json): GatewayInput {
  const input: Json = { operation };
  for (const k of ["client_id", "name", "amount", "item_description", "service", "tax_rate", "due_date", "currency", "draft", "notes"]) {
    if (args[k] !== undefined) input[k] = args[k];
  }
  return input as GatewayInput;
}

/** Vista previa de factura + hash de aprobación; no factura nada. */
async function invoicePreview(args: Json) {
  const { body } = await gateway(invoiceInput("create_invoice", args));
  if (body.ok !== true || body.preview !== true) return { ok: false, ...body };
  const client = body.client as { id: string; company_name: string };
  const s = body.summary as { description: string; tax_rate: string; due_date: string; currency: string };
  const taxRate = Number.parseFloat(s.tax_rate);
  const hash = invoiceHash({ clientId: client.id, amount: args.amount, description: s.description, taxRate, dueDate: s.due_date, currency: s.currency, draft: args.draft === true });
  return { ...body, approval_hash: hash, next_step: "Enseña a Samuel cliente, concepto, total y vencimiento. Solo si dice sí explícito, invoice_confirm con approved:true, approval_hash y los MISMOS valores (incluye due_date)." };
}

async function invoiceConfirm(args: Json) {
  if (args.approved !== true) throw new WriteError("Falta la aprobación explícita de Samuel (approved:true).", 400, "approval_required", "Primero invoice_preview y enséñale el total.");
  if (typeof args.approval_hash !== "string" || !args.approval_hash) throw new WriteError("Falta approval_hash de la vista previa.", 400, "approval_required", "Ejecuta invoice_preview y usa su approval_hash.");
  if (typeof args.due_date !== "string" || !args.due_date) throw new WriteError("Pasa due_date exactamente como salió en la vista previa.", 400, "approval_required");
  const preview = (await invoicePreview(args)) as Json;
  if (preview.ok !== true) return preview;
  if (preview.approval_hash !== args.approval_hash) {
    throw new WriteError("Los datos de la factura cambiaron respecto a lo que Samuel aprobó.", 409, "approval_mismatch", "Repite invoice_preview y vuelve a pedir su aprobación.");
  }
  const { body } = await gateway(invoiceInput("confirm_invoice", args));
  return body;
}

export async function runHub(args: Json) {
  const action = String(args.action ?? "");
  if (action === "invoice_preview") return invoicePreview(args);
  if (action === "invoice_confirm") return invoiceConfirm(args);
  const operation = HUB_ACTIONS[action];
  if (!operation) {
    throw new WriteError(`action debe ser ${[...Object.keys(HUB_ACTIONS), "invoice_preview", "invoice_confirm"].join(", ")}`, 400, "invalid_action");
  }
  const { body } = await gateway(gatewayInput(operation, args));
  return body;
}

export async function runEmail(args: Json) {
  const action = String(args.action ?? "");
  if (action !== "preview" && action !== "send") throw new WriteError("action debe ser preview o send", 400, "invalid_action");
  const to = typeof args.to === "string" ? args.to.trim() : "";
  const subject = typeof args.subject === "string" ? args.subject.trim() : "";
  const body = typeof args.body === "string" ? args.body : "";
  if (!to) throw new WriteError("to es obligatorio", 400, "invalid_input");
  if (!subject) throw new WriteError("subject es obligatorio", 400, "invalid_input");
  if (!body.trim()) throw new WriteError("body es obligatorio", 400, "invalid_input");
  const cc = typeof args.cc === "string" ? args.cc : null;
  const replyTo = typeof args.reply_to_message_id === "string" ? args.reply_to_message_id : null;
  const hash = emailHash({ to, cc, subject, body, reply_to_message_id: replyTo });
  if (action === "preview") {
    return { ok: true, preview: true, email: { to, cc, subject, body, reply_to_message_id: replyTo }, approval_hash: hash, next_step: "Enséñale a Samuel destinatario, asunto y texto completo. Solo si dice sí explícito, send con approved:true y este approval_hash." };
  }
  if (args.approved !== true) throw new WriteError("Falta la aprobación explícita de Samuel (approved:true).", 400, "approval_required", "Primero preview y enséñale el correo completo.");
  if (args.approval_hash !== hash) throw new WriteError("El correo cambió respecto a lo que Samuel aprobó.", 409, "approval_mismatch", "Repite preview y vuelve a pedir su aprobación.");
  if (!gmailConfigured()) throw new WriteError(`Gmail no está conectado. Faltan: ${missingGmailEnvVars().join(", ")}.`, 503, "gmail_not_configured");
  const email = await sendEmail({ to, subject, body, cc, reply_to_message_id: replyTo });
  return { ok: true, email, message: `Correo enviado a ${email.to}.` };
}
