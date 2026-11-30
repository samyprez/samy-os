import { NextResponse } from "next/server";
import { READ_TOOL, runReadOperation } from "@/lib/server/mcp-read";
import { accessTokenCanRead, accessTokenCanWrite, accessTokenValid } from "@/lib/server/mcp-oauth";
import { PRIORITIES, providerStatus, recipientBook, sendWhatsAppNotification } from "@/lib/server/notifications";
import { runWordPress, WpError } from "@/lib/server/wordpress";
import { EMAIL_TOOL_NAME, HUB_TOOL_NAME, runEmail, runHub, WriteError } from "@/lib/server/mcp-write";
import { templateNames } from "@/lib/server/notification-formatters";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Servidor MCP de Samy OS.
 *
 * Existe porque las rutinas programadas de ChatGPT corren en un chat normal, y
 * ahí no hay Actions de GPT: solo conectores. Un GPT personalizado sí tiene
 * Actions, pero pierde vidIQ, que es de donde el Channel Manager saca los datos
 * del canal. Un conector MCP es lo único que da las dos cosas a la vez, y lo ven
 * las cinco rutinas sin tocar ninguna.
 */

const PROTOCOL_VERSION = "2024-11-05";

const TOOLS = [
  {
    name: "enviar_whatsapp",
    description:
      "Manda un aviso corto por WhatsApp al teléfono de Samuel. Úsalo al cerrar una rutina programada (auditoría del canal, radar de contenido, control de gastos). El informe largo sigue yendo por correo: aquí van pocas líneas.",
    inputSchema: {
      type: "object",
      properties: {
        message: {
          type: "string",
          description: "Texto del aviso, en español y breve. Alternativa a usar una plantilla.",
        },
        template: {
          type: "string",
          enum: ["samyprez-youtube", "generic"],
          description:
            "Formato: 'samyprez-youtube' para el canal (rellena do_next, prep_next, kpi) o 'generic' para el resto (title, body, items, action).",
        },
        data: {
          type: "object",
          description: "Campos de la plantilla. Los vacíos se omiten del mensaje.",
          properties: {
            do_next: { type: "string", description: "Lo que Samuel tiene que hacer ahora." },
            prep_next: { type: "string", description: "Lo siguiente a preparar." },
            kpi: { type: "string", description: "La métrica a vigilar, en una frase." },
            title: { type: "string", description: "generic: encabezado del aviso." },
            body: { type: "string", description: "generic: resumen en una o dos frases." },
            items: { type: "array", items: { type: "string" }, description: "generic: lista de puntos." },
            action: { type: "string", description: "generic: la acción a tomar." },
            note: { type: "string", description: "Una línea extra de contexto." },
          },
        },
        source: {
          type: "string",
          description:
            "Qué rutina avisa: samyprez-youtube, dominican-content-radar, money-tracker, amazing-solutions o system-alert.",
        },
        priority: { type: "string", enum: [...PRIORITIES], description: "Por defecto 'normal'." },
        to: {
          type: "string",
          description: "Alias del destinatario ('samy', 'partner', 'all'). Si se omite, va a Samuel.",
        },
      },
    },
  },
  {
    name: "estado_whatsapp",
    description:
      "Comprueba que el gateway de WhatsApp está configurado, sin gastar un mensaje. Útil para diagnosticar antes de culpar al envío.",
    inputSchema: { type: "object", properties: {} },
  },
];

const WP_TOOL_NAME = "gestionar_wordpress";
const WP_TOOL = {
  name: WP_TOOL_NAME,
  description:
    "Sitio WordPress de Samuel (amazingsolutions.ca). Flujo: create_draft (nunca publica) → preview → enseña a Samuel el enlace de vista previa y los avisos SEO → solo si él aprueba de forma explícita, publish con approved:true y el approval_hash de la última preview. Nunca publiques sin su sí. unpublish lo regresa a borrador; delete_draft envía un borrador a la papelera.",
  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  inputSchema: {
    type: "object",
    additionalProperties: false,
    required: ["action"],
    properties: {
      action: { type: "string", enum: ["list", "preview", "create_draft", "publish", "unpublish", "delete_draft"] },
      site: { type: "string", description: "Alias del sitio. Omítelo para amazing (amazingsolutions.ca)." },
      post_type: { type: "string", enum: ["post", "page"], description: "Por defecto post (entrada de blog)." },
      post_id: { type: "integer", description: "Para preview, publish, unpublish y delete_draft." },
      title: { type: "string", description: "create_draft. Idealmente ≤60 caracteres." },
      content: { type: "string", description: "create_draft. HTML: <h2>, <p>, <ul>, <a>. Sin <h1>. Imágenes con alt." },
      excerpt: { type: "string", description: "create_draft. Descripción para buscadores y redes, 70–160 caracteres." },
      slug: { type: "string", description: "create_draft. URL corta en minúsculas con guiones, sin acentos." },
      categories: { type: "array", items: { type: "string" }, description: "Nombres de categorías que ya existen." },
      tags: { type: "array", items: { type: "string" }, description: "Nombres de etiquetas que ya existen." },
      featured_image_url: { type: "string", description: "URL https pública de la imagen destacada (JPEG/PNG/WebP/GIF, ≤8 MB)." },
      featured_image_alt: { type: "string", description: "Obligatorio con featured_image_url: texto alternativo." },
      status: { type: "string", description: "Solo list: draft, publish, pending o any." },
      query: { type: "string", description: "Solo list: texto a buscar." },
      limit: { type: "integer", minimum: 1, maximum: 25 },
      approved: { type: "boolean", description: "publish/unpublish: true SOLO si Samuel dijo sí explícito tras ver la vista previa." },
      approval_hash: { type: "string", description: "publish: el approval_hash de la última preview/create_draft; si el texto cambió, se rechaza." },
    },
  },
};

const HUB_TOOL = {
  name: HUB_TOOL_NAME,
  description:
    "Escribe en el Amazing Business Hub y el calendario de Samuel: tareas, notas, clientes, proyectos, eventos y facturas. Facturas en dos pasos: invoice_preview (no factura) → enseña cliente, concepto y total a Samuel → solo con su sí explícito, invoice_confirm con approved:true y approval_hash. Si hay varios clientes o proyectos parecidos, pregunta cuál.",
  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  inputSchema: {
    type: "object",
    additionalProperties: false,
    required: ["action"],
    properties: {
      action: { type: "string", enum: ["create_task", "complete_task", "create_note", "create_client", "update_client", "create_project", "update_project", "add_project_note", "create_event", "delete_event", "invoice_preview", "invoice_confirm"] },
      title: { type: "string", description: "Título de tarea, proyecto, nota o evento (delete_event: nombre del evento)." },
      body: { type: "string", description: "create_note: texto de la nota." },
      priority: { type: "string", enum: ["Alta", "Media", "Baja"], description: "create_note: Alta la marca urgente." },
      name: { type: "string", description: "Nombre del cliente (create_client, update_client, facturas) o cliente asociado a la tarea/proyecto." },
      client_id: { type: "string", description: "Id del cliente si ya lo conoces." },
      contact: { type: "string" }, email: { type: "string" }, phone: { type: "string" }, website: { type: "string" },
      service: { type: "string" }, status: { type: "string" }, description: { type: "string" },
      task_id: { type: "string", description: "complete_task: id o título de la tarea." },
      project: { type: "string", description: "update_project, add_project_note: nombre o id del proyecto." },
      progress_percent: { type: "number" }, delivery_date: { type: "string", description: "YYYY-MM-DD" }, due_date: { type: "string", description: "YYYY-MM-DD. En invoice_confirm pasa el de la vista previa." },
      note: { type: "string", description: "add_project_note: texto." },
      next_step: { type: "string" },
      starts_at: { type: "string", description: "create_event: fecha-hora ISO." }, ends_at: { type: "string" }, location: { type: "string" },
      amount: { type: "number", description: "Facturas: subtotal en dólares, sin impuestos." },
      item_description: { type: "string", description: "Facturas: concepto." },
      tax_rate: { type: "number", description: "Facturas: porcentaje; por defecto 13 (HST Ontario)." },
      currency: { type: "string", description: "Facturas: por defecto cad." },
      draft: { type: "boolean", description: "Facturas: true SOLO si Samuel pidió dejarla en borrador sin enviar." },
      notes: { type: "string" },
      approved: { type: "boolean", description: "invoice_confirm: true SOLO si Samuel dijo sí explícito tras ver la vista previa." },
      approval_hash: { type: "string", description: "invoice_confirm: el approval_hash de invoice_preview." },
    },
  },
};

const EMAIL_TOOL = {
  name: EMAIL_TOOL_NAME,
  description:
    "Correo desde el Gmail de Samuel. preview prepara el borrador y da un approval_hash (no envía). Enseña destinatario, asunto y texto completo a Samuel; solo con su sí explícito, send con approved:true y el mismo approval_hash. Nunca inventes direcciones.",
  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  inputSchema: {
    type: "object",
    additionalProperties: false,
    required: ["action", "to", "subject", "body"],
    properties: {
      action: { type: "string", enum: ["preview", "send"] },
      to: { type: "string", description: "Destinatario(s), separados por coma." },
      subject: { type: "string" },
      body: { type: "string", description: "Texto plano, cierra con el nombre de Samuel." },
      cc: { type: "string" },
      reply_to_message_id: { type: "string", description: "Id del mensaje al que se responde." },
      approved: { type: "boolean", description: "send: true SOLO si Samuel dijo sí explícito." },
      approval_hash: { type: "string", description: "send: el approval_hash de preview." },
    },
  },
};

function unauthorized(origin: string) {
  // La cabecera dice dónde descubrir el OAuth: sin ella el cliente solo ve un
  // 401 y no sabe que puede autenticarse.
  return NextResponse.json(
    { jsonrpc: "2.0", error: { code: -32001, message: "No autorizado" }, id: null },
    {
      status: 401,
      headers: {
        "WWW-Authenticate": `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource"`,
      },
    },
  );
}

function result(id: unknown, value: unknown) {
  return NextResponse.json({ jsonrpc: "2.0", id, result: value });
}

function failure(id: unknown, code: number, message: string) {
  return NextResponse.json({ jsonrpc: "2.0", id, error: { code, message } });
}

/** El contenido textual es lo que el modelo lee; el error va marcado aparte. */
function toolText(text: string, isError = false) {
  return { content: [{ type: "text", text }], isError };
}

async function callTool(name: string, args: Record<string, unknown>, canRead = false, canWrite = false) {
  if (name === HUB_TOOL_NAME || name === EMAIL_TOOL_NAME) {
    if (!canWrite) {
      console.info("[mcp] escritura denegada: el token no tiene permiso de escritura");
      return toolText("permission_missing: vuelve a autorizar el conector Samy OS marcando la casilla de escritura.", true);
    }
    try {
      return toolText(JSON.stringify(name === HUB_TOOL_NAME ? await runHub(args) : await runEmail(args)));
    } catch (e) {
      if (e instanceof WriteError) return toolText(JSON.stringify({ ok: false, error: e.code, message: e.message, hint: e.hint ?? null }), true);
      throw e;
    }
  }
  if (name === WP_TOOL_NAME) {
    if (!canWrite) {
      console.info("[mcp] escritura denegada: el token no tiene permiso de escritura");
      return toolText("permission_missing: vuelve a autorizar el conector Samy OS marcando la casilla de escritura.", true);
    }
    try {
      return toolText(JSON.stringify(await runWordPress(args)));
    } catch (e) {
      if (e instanceof WpError) return toolText(JSON.stringify({ ok: false, error: e.code, message: e.message, hint: e.hint ?? null }), true);
      throw e;
    }
  }
  if (name === READ_TOOL.name) {
    if (!canRead) {
      // Sin datos del token: solo deja constancia de que llegó uno de avisos.
      console.info("[mcp] lectura denegada: el token es solo de avisos");
      return toolText("permission_missing: vuelve a autorizar lectura en el conector Samy OS existente.", true);
    }
    return toolText(JSON.stringify(await runReadOperation(args)));
  }
  if (name === "estado_whatsapp") {
    const status = providerStatus();
    const aliases = Object.keys(recipientBook()).join(", ") || "ninguno";
    return toolText(
      status.configured
        ? `Configuración presente (sin prueba de entrega). Proveedor: ${status.provider}. Destinatarios: ${aliases}. Plantillas: ${templateNames().join(", ")}.`
        : `Gateway NO configurado. Faltan variables: ${status.missing_env.join(", ")}.`,
      !status.configured,
    );
  }

  if (name !== "enviar_whatsapp") return toolText(`Herramienta desconocida: ${name}`, true);

  const outcome = await sendWhatsAppNotification(args);
  if (outcome.sent > 0 && outcome.failed === 0) {
    const sids = outcome.results.map((r) => r.sid).filter(Boolean).join(", ");
    return toolText(`Aviso entregado a Twilio. Message SID: ${sids}.`);
  }
  const reasons = outcome.results
    .filter((r) => r.status !== "sent")
    .map((r) => `${r.to}: ${r.error}${r.hint ? ` — ${r.hint}` : ""}`)
    .join(" | ");
  return toolText(
    `No se pudo enviar (${outcome.sent} de ${outcome.results.length}). ${reasons}`,
    outcome.sent === 0,
  );
}

export async function POST(request: Request) {
  const origin = new URL(request.url).origin;

  const header = request.headers.get("authorization") || "";
  const token = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
  if (!token || !accessTokenValid(token)) return unauthorized(origin);

  let body: { method?: string; id?: unknown; params?: Record<string, unknown> };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return failure(null, -32700, "JSON inválido");
  }

  if (!body || typeof body !== "object" || Array.isArray(body)) return failure(null, -32600, "Invalid request");
  if (body.params !== undefined && (!body.params || typeof body.params !== "object" || Array.isArray(body.params))) return failure(body.id ?? null, -32602, "Invalid params");
  const { method, id } = body;
  const params = body.params || {};

  switch (method) {
    case "initialize":
      return result(id, {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: { name: "samy-os", version: "1.0.0" },
      });

    // Una notificación no lleva id y no espera respuesta con contenido.
    case "notifications/initialized":
    case "notifications/cancelled":
      return new NextResponse(null, { status: 202 });

    case "ping":
      return result(id, {});

    case "tools/list":
      // Advertise a stable catalog; callTool still enforces read consent before provider access.
      return result(id, { tools: [...TOOLS, READ_TOOL, WP_TOOL, HUB_TOOL, EMAIL_TOOL] });

    case "tools/call": {
      if (params.arguments !== undefined && (!params.arguments || typeof params.arguments !== "object" || Array.isArray(params.arguments))) return failure(id, -32602, "Invalid arguments");
      const name = String(params.name || "");
      const args = (params.arguments && typeof params.arguments === "object" ? params.arguments : {}) as Record<
        string,
        unknown
      >;
      try {
        return result(id, await callTool(name, args, accessTokenCanRead(token), accessTokenCanWrite(token)));
      } catch (error) {
        const message = error instanceof Error ? error.message : "Error desconocido";
        console.error("[mcp] tool error", name, message);
        // Un fallo de la herramienta se devuelve como resultado, no como error
        // JSON-RPC: así el modelo lo lee y lo puede contar en su informe.
        return result(id, toolText(message, true));
      }
    }

    default:
      return failure(id, -32601, `Método no soportado: ${method}`);
  }
}

/** Sin transporte SSE: este servidor responde JSON en la misma petición. */
export async function GET(request: Request) {
  const origin = new URL(request.url).origin;
  const header = request.headers.get("authorization") || "";
  const token = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
  if (!token || !accessTokenValid(token)) return unauthorized(origin);
  return new NextResponse("Method Not Allowed", { status: 405, headers: { Allow: "POST" } });
}

