# Estado de Samy OS

> **Para qué sirve este archivo.** Es el resumen de contexto del proyecto. Súbelo
> al Proyecto de Claude (o pásalo al inicio de un chat nuevo) para que el
> asistente sepa dónde vamos sin tener que reconstruirlo desde los commits.
> Cuando cambie algo importante, actualízalo — es la memoria del proyecto.

**Última actualización:** 28 de noviembre de 2026 — verificado en vivo contra producción
**Repo:** https://github.com/samyprez/samy-os
**Producción:** https://samy-os-seven.vercel.app (Vercel, deploy automático desde `main`)

---

## Qué es Samy OS

El backend operativo y el dashboard de **Walie**, el asistente de Samuel.
La superficie principal de conversación es **ChatGPT** (vía GPT Action); el
dashboard web es para revisión visual y control manual.

```
ChatGPT / voz  →  API segura de Samy OS  →  Supabase + Hub + Google  →  dashboard
```

Todo pasa por un solo cerebro: `lib/server/gateway-operations.ts`
(`runGatewayOperation`). Tres puertas distintas entran ahí:

| Puerta | Ruta | Autenticación |
|---|---|---|
| ChatGPT | `POST /api/chatgpt` | Bearer `ASSISTANT_API_KEY` |
| Dashboard y voz en el navegador | `POST /api/dashboard` | Token de sesión Supabase del usuario |
| Enviar correo (aparte, a propósito) | `POST /api/chatgpt/send-email` y `/api/dashboard/send-email` | igual que arriba |
| Avisos por WhatsApp (cualquier automatización) | `POST /api/notifications/whatsapp` | Bearer `NOTIFICATION_API_KEY` |

Enviar correo vive en su propia ruta porque ChatGPT marca la confirmación
**por operación**, no por campo: el gateway principal es
`x-openai-isConsequential: false` (para que la voz funcione sin preguntar cada
vez) y enviar correo es `true` (siempre confirma).

---

## Dónde vive cada dato (esto cambió el 10–11 de agosto)

| Dato | Vive en | Módulo |
|---|---|---|
| **Tareas** (`list_tasks`, `create_task`, `complete_task`) | **Amazing Business Hub** — son *proyectos* del Hub | `lib/server/hub.ts` |
| **Proyectos, clientes, facturas** | **Amazing Business Hub** | `lib/server/hub.ts` |
| **Notas** (`list_notes`, `create_note`) | **Hub**, en el tablero de recordatorios | `lib/server/hub.ts` |
| **Eventos** (`list_events`, `create_event`, `delete_event`) | **Google Calendar real** (calendario `primary`) | `lib/server/calendar.ts` |
| **Correo** (`search_email`, `read_email`, enviar) | **Gmail API** | `lib/server/gmail.ts` |
| **Salud** (`list_health`, `create_health`) | Supabase de Samy OS, tabla `health_entries` | gateway |
| **Marcas** (`list_brands`, `create_brand`) | Supabase de Samy OS | gateway |
| **WhatsApp entrante / conversaciones** (empezado, no terminado) | WhatsApp Business Cloud API | `lib/server/whatsapp.ts` |
| **WhatsApp entrante por Twilio + borradores a terceros** (en `main`, desplegado y configurado: migración 004 aplicada, `TWILIO_WEBHOOK_URL` en Vercel, webhook funcionó el 9-nov — entrante y acuse de entrega registrados. `GET /api/whatsapp/twilio` con el Bearer de avisos lo diagnostica; ver error abierto nº 5) | Supabase de Samy OS, `whatsapp_messages` / `whatsapp_drafts` | `app/api/whatsapp/twilio`, `app/api/whatsapp/drafts` — ver `docs/whatsapp-gateway.md` |
| **Stripe, Hostinger ×2, WordPress** (lectura; sin credenciales todavía) | Proveedor nativo | `lib/server/connectors.ts` |
| **Avisos salientes por WhatsApp** (listo) | Twilio WhatsApp | `lib/server/notifications.ts` + `lib/server/twilio-whatsapp.ts` — ver `docs/whatsapp-gateway.md` |
| **Conector MCP para ChatGPT** (listo) | OAuth propio, sin estado | `app/api/mcp/` + `lib/server/mcp-oauth.ts`. Es lo que usan las tareas programadas: corren en chat normal, donde no hay Actions de GPT pero sí conectores. |

**Las tablas propias de Samy OS para tareas, clientes, notas y eventos quedaron
retiradas.** Los nombres de operación (`create_task`, etc.) se conservaron
porque son el vocabulario que ChatGPT ya conocía, pero por dentro son alias
sobre el Hub.

Nota importante sobre el Hub: su esquema se leyó de la base de datos en vivo,
**no** de las migraciones del repo, porque esas ya no coinciden.
`projects.status` es `pending|in_progress|monthly|urgent|completed`, y los
clientes usan `company_name`, no `name`.

---

## Integraciones

### Google (Gmail + Calendar) — una sola cuenta OAuth
Google emite **un** refresh token por (cliente, conjunto de scopes), así que
Calendar no necesitó una segunda app: solo se amplió el scope que Samuel
autoriza. Los dos módulos comparten `getAccessToken()` de `gmail.ts`.

Scopes: `gmail.readonly`, `gmail.send`, `calendar`.

**Trampa conocida:** si la app de Google Cloud sigue en modo **Testing**, el
refresh token **caduca a los 7 días**. Si `/api/health` reporta
`gmail.works: false` con `invalid_grant`, hay que volver a generar el token
abriendo:
`https://samy-os-seven.vercel.app/api/google/auth?token=<ASSISTANT_API_KEY>`
y copiando el valor que imprime el callback (Google no lo vuelve a mostrar).
Publicar la app quita esa caducidad.

Si Calendar da error de *insufficient scope*, es que el refresh token es
anterior al consentimiento de Calendar → volver a generarlo.

### ChatGPT (GPT Action)
El OpenAPI se genera de una sola fuente: `lib/server/openapi-schema.ts`, servido
en `/openapi.json` y `/api/chatgpt/openapi`.

**Nunca crear `public/openapi.json`** — un archivo ahí tapa la ruta y las dos
copias se separan; ese fue exactamente el bug que apuntó ChatGPT al endpoint
equivocado.

**Después de agregar una operación hay que re-importar el esquema en el editor
del GPT** (Configurar → Acciones → engranaje → Importar desde URL). Si no,
ChatGPT sigue con el contrato viejo y dice, con razón, que no tiene esa acción.

### WhatsApp Business (a medias)
Coexistence activado: Samuel sigue usando la app de WhatsApp Business en el
teléfono y la API ve las mismas conversaciones. Dos límites de Meta mandan el
diseño: la ventana de 24 h (fuera de ella solo plantillas aprobadas) y los
webhooks que se reintentan, así que los handlers son idempotentes y responden
200 rápido. Webhook en `app/api/whatsapp/webhook/route.ts`.

### Registro de conectores — `connector_status` (28-nov-2026)
La operación `connector_status` (antes solo en el MCP) ahora responde también
por el gateway (`/api/chatgpt` y `/api/dashboard`, commit e70b619): prueba cada
integración con una lectura real, no mirando claves. Estado verificado en
producción el 28-nov: Gmail, Calendar, Hub, Twilio (auth + envío), **Stripe** y
**Hostinger cuenta 1** → `read_verified`; Hostinger 2 y WordPress →
`not_configured`; Metricool y Google Ads → `not_implemented`. ChatGPT puede
responder por voz "¿cómo están mis integraciones?" con esta operación.

### Stripe — lecturas y conciliación (29-nov-2026)
Solo lectura; los links de pago y las facturas se crean en el Hub (`create_invoice`),
nunca aquí. Operaciones del gateway/MCP: `list_payments` (con `query` = email o
nombre, y/o `status`), `list_failed_payments`, `list_refunds`, `reconcile_invoices`.
La clave de Vercel es la restringida «Samy OS lectura» (`rk_live_…`), con **Read**
en Payment Intents, Charges and Refunds, Customers, Checkout Sessions e Invoices.
Si falta uno, `reconcile_invoices` responde `complete: false` y dice cuál.

Trampas que ya costaron tiempo:
- El Hub guarda `total_amount` en **centavos**; Stripe se normaliza a dólares.
- La cuenta de Stripe usa la API 2019-05-16 (sin `/search`): las búsquedas fijan `Stripe-Version: 2020-08-27`.
- Los pagos se ligan a facturas por `metadata.invoice_id` (Invoices de Stripe, Checkout, PaymentIntents), igual que el webhook del Hub.
- Un correo o aviso nunca prueba un cobro; «vencida sin pago» puede ser un pago por Interac o efectivo.

### WordPress — amazingsolutions.ca conectado (29-nov-2026)
Lectura verificada con contraseña de aplicación («Samy OS», usuario `kandhal`).
Vercel: `WP_SITES=amazing`, `WP_AMAZING_URL`, `WP_AMAZING_USER`, `WP_AMAZING_APP_PASSWORD` (secreta).
Para añadir otro sitio: alias nuevo en `WP_SITES` y sus tres variables `WP_<ALIAS>_*`.
Trampas: Hostinger Tools trae «Disable application passwords» y lo oculta del perfil
(se apagó ese interruptor); Jetpack no se pudo instalar porque ese WP es 6.7.12 y
WordPress.org lo marca incompatible. torontodominicano.com se ve por Jetpack/WordPress.com
(blog 255646887), no por este conector. Solo lectura: publicar sigue pendiente.

---

## Variables de entorno en Vercel

```text
# Samy OS (Supabase propio)
NEXT_PUBLIC_SUPABASE_URL
NEXT_PUBLIC_SUPABASE_ANON_KEY
SUPABASE_SERVICE_ROLE_KEY
SAMY_OS_OWNER_USER_ID        # preferido, o SAMY_OS_OWNER_EMAIL

# Amazing Business Hub (Supabase aparte)
HUB_SUPABASE_URL
HUB_SUPABASE_SERVICE_ROLE_KEY

# Asistente
OPENAI_API_KEY
OPENAI_MODEL
ASSISTANT_API_KEY            # el bearer del gateway (legacy: SAMY_OS_API_TOKEN)

# Google (Gmail + Calendar)
GOOGLE_CLIENT_ID
GOOGLE_CLIENT_SECRET
GOOGLE_REFRESH_TOKEN

# WhatsApp
WHATSAPP_VERIFY_TOKEN
WHATSAPP_APP_SECRET
```

`SUPABASE_SERVICE_ROLE_KEY` y `ASSISTANT_API_KEY` **nunca** van al navegador.

**Dónde está la service-role key:** Supabase ya no usa la palabra "service role"
en ningún lado. Está en **Settings → API Keys → "Secret keys"**, como un valor
`sb_secret_...`. La "Publishable key" (`sb_publishable_...`) de la misma página
es la pública y no sirve. Copiar con el ícono, no a mano — el id del proyecto
está al lado y es fácil agarrarlo por error.

**Verificación:** `GET /api/health` distingue *configurado* de *funciona de
verdad* — ejerce la service-role key y el refresh token con llamadas reales.
`chatgptGateway` tiene que ser `true`.

---

## ⛔ QUÉ NO BORRAR NUNCA — y por qué

**Esta es la respuesta a "¿qué pasa si borro esto?". Léela antes de tocar nada
en Vercel, Supabase o Google Cloud.**

### `samy-os` es lo que hace funcionar la voz de ChatGPT con el dashboard

La cadena completa, verificada el 20 de agosto de 2026:

```
Tú hablas en ChatGPT (el GPT "Samy OS")
        ↓  GPT Action, bearer ASSISTANT_API_KEY
samy-os-seven.vercel.app/api/chatgpt   ← EL PUENTE. Si esto muere, la voz muere.
        ↓  runGatewayOperation
Hub Supabase (uxkdqtfbtmcjhmdiryfq)  +  Google Calendar  +  Gmail
        ↓
dashboard.amazingsolutions.ca  (lo que ves)
```

El GPT vive en:
`https://chatgpt.com/g/g-6a760c8a76d88191a01182af12dfb233-samy-os`
y el botón verde **Walie → Hablar** del dashboard apunta exactamente ahí.

**Si borras el proyecto `samy-os` de Vercel, o su repo, o `ASSISTANT_API_KEY`:**
el dashboard sigue viéndose igual, pero ChatGPT deja de poder crear tareas,
notas, clientes y eventos. La voz queda muerta y no es obvio por qué. El
dashboard **no** te va a avisar.

Cosas que parecen basura y no lo son:
- **`samy-os-seven.vercel.app`** — el nombre suena a proyecto de prueba. No lo es.
- **Las tablas viejas de Supabase de Samy OS** (`clients`, `tasks`, `notes`,
  `events`) — ya no las usa el gateway, **pero la pantalla de
  `samy-os-seven.vercel.app/dashboard` todavía las lee**. Si las borras, esa
  pantalla se rompe. Primero hay que migrar esa UI a `/api/dashboard`.
  `brands` y `health_entries` **sí** están en uso activo.
- **`GOOGLE_REFRESH_TOKEN`** — es el mismo para Gmail y Calendar. Borrarlo
  tumba los dos a la vez.
- **`HUB_SUPABASE_SERVICE_ROLE_KEY`** — sin esto el gateway no puede tocar
  tareas, clientes, notas ni facturas. Es la mitad del sistema.

### Verificación rápida de que todo sigue vivo

`https://samy-os-seven.vercel.app/api/health` — todo tiene que decir `true`.
Estado al 20 de agosto de 2026: Supabase ✓, OpenAI ✓, gateway ✓,
Gmail ✓ (samyprez@gmail.com), Calendar ✓, Hub ✓.

---

## Mapa de las apps (hay TRES, no una)

| App | Dirección | Qué es | Código |
|---|---|---|---|
| **Samy OS** | `samy-os-seven.vercel.app` | El puente/gateway. Su dashboard propio está desactualizado. | `github.com/samyprez/samy-os` |
| **Amazing Business Hub** | `app.amazingsolutions.ca` | Sistema de registro: clientes, proyectos, facturas. Auth con Supabase. | `github.com/samyprez/amazing-business-hub` |
| **Dashboard nuevo** | `dashboard.amazingsolutions.ca` | El que usas todos los días. Auth con **Clerk**. Secciones: Dashboard, Notas, Calendario, Tareas, Growth OS, Clientes, Email Marketing, Facturas, Servicios, Link Payments, Suscripciones. | **`github.com/samyprez/amazing-solutions-crm`** (privado; localizado el 28-nov-2026 — local en `C:\Users\samyp\amazing-solutions-crm`, ojo: esa copia estaba 26 commits detrás y con cambios sin commitear) |

**Ojo con esto:** `dashboard.amazingsolutions.ca` **no** es el repo
`amazing-business-hub`. Su código vive en **`samyprez/amazing-solutions-crm`**
(repo privado de GitHub) — localizado el 28-nov-2026 buscando proyectos con
Clerk en el PC y confirmado porque `/auth/sign-in` del sitio vivo responde y
el repo tiene `/dashboard/calendario` ("mismo calendario que usa Walie").

---

## Errores abiertos (verificados en vivo el 20 de agosto de 2026)

1. **Las horas del calendario salen en UTC, 4 horas adelantadas**, en
   `dashboard.amazingsolutions.ca/dashboard/calendario`. Comprobado contra la
   API de Google: "Excercise" es 6:00–7:00 AM y se muestra 10:00–11:00; el
   vuelo DM 5862 es 7:15–11:45 PM y se muestra 23:15–3:45. Además del display,
   esto va a agrupar mal por fecha los eventos de la noche. Falta forzar
   `America/Toronto` al renderizar.
   **RESUELTO (28-nov-2026):** rama `fix/calendario-timezone` en
   `amazing-solutions-crm` (horas, agrupación y Hoy/Mañana ancladas a
   America/Toronto), mergeada a `main` con el OK de Samuel (commit 1b2943a,
   desplegada por Vercel).

2. **Prefetches de Next.js devolviendo 503** en el dashboard nuevo (las URLs
   `?_rsc=...` de casi todas las secciones). Las páginas cargan bien al hacer
   clic, así que no es urgente, pero está ahí.
   **Intento del 28-nov-2026:** sin sesión no se reproduce (Clerk devuelve 404
   en rutas protegidas). Hace falta reproducirlo con la sesión de Samuel
   (DevTools → Network, filtrar `_rsc`) para ver el error real del 503.
   **CERRADO (28-nov-2026):** reproducido el escenario con la sesión real de
   Samuel vía Claude in Chrome: navegación cliente por todas las secciones del
   dashboard (clients, calendario, overview, projects, invoices, growth,
   email-marketing, services, link-payments, subscriptions, payroll, settings
   + 22 prefetches de fichas de clientes). 37 peticiones `?_rsc=` y **todas
   devolvieron 200** — cero 503. Los 503 de la auditoría del 8-nov fueron
   transitorios (o quedaron arreglados por los deploys posteriores). Si
   reaparecen: DevTools → Network, filtrar `_rsc`, y anotar la respuesta.

3. **Nota propia de Samuel, "🔥 FIX THIS":** las alertas llegan al correo pero
   al hacer clic no llevan al dashboard.
   **Causa encontrada y fix listo (28-nov-2026):** los correos (alertas diarias
   del cron `follow-up` y correos a clientes de `email/send`) arman sus enlaces
   con `NEXT_PUBLIC_SITE_URL ?? 'http://localhost:3000'`; sin esa variable en
   Vercel, el botón "Ver Dashboard" apunta a localhost. El fix (fallback a
   `https://app.amazingsolutions.ca`, `SITE_URL` en `src/lib/email`) está en la
   rama `fix/enlaces-correos` de `amazing-solutions-crm`, **mergeada a `main`
   con el OK de Samuel (commit 21002c4, desplegada por Vercel) — RESUELTO**.
   La próxima alerta diaria (9 AM) debe traer el botón apuntando al dominio
   real. Refuerzo opcional: definir
   `NEXT_PUBLIC_SITE_URL=https://app.amazingsolutions.ca` en Vercel.

4. **La pantalla de `samy-os-seven.vercel.app/dashboard` quedó desconectada.**
   Muestra Eventos 0 y 3 clientes de prueba porque lee las tablas retiradas.
   La ruta `/api/dashboard` ya existe con el cerebro correcto; falta migrar la
   UI a usarla.
   **RESUELTO (28-nov-2026):** `SamyOSApp.tsx` ya no toca las tablas retiradas
   ni siembra datos de prueba: carga por el gateway (overview + list_tasks +
   list_brands + list_health) y escribe con operaciones del gateway (commits
   e1ef079+). Verificado contra producción: overview devuelve los datos reales
   del Hub (8 tareas activas, 50 clientes, 7 notas, 25 eventos de Google
   Calendar). Borrar solo existe para eventos; clientes/tareas/notas/marcas se
   gestionan en el Hub. `VoiceCommand.tsx` (código muerto que referenciaba las
   tablas viejas) fue borrado el mismo día.

5. **El resumen diario de WhatsApp falla desde el 10-nov-2026 — causa
   confirmada el 28-nov en la consola de Twilio:** la cuenta está en **Trial**
   y envía desde el **sandbox** (`whatsapp:+14155238886`). El sandbox solo
   entrega a números "unidos" (join) y esa unión **caduca a las 72 h**: por
   eso funcionó el 9-nov y todos los envíos posteriores aparecen `Failed` en
   Monitor → Logs → Messaging con el **error 63015** ("Channel Sandbox can
   only send messages to phone numbers that have joined the Sandbox",
   confirmado en el SID del 28-nov). En nuestra tabla quedan `queued` porque
   Twilio **no manda StatusCallback cuando el sandbox rechaza por 63015**
   ("no HTTP requests logged"); los receipts en sí funcionan — verificado el
   28-nov: Samuel reenvió el `join`, un aviso de prueba salió `delivered` y
   el callback actualizó la fila en 3 segundos. **El parche caduca a las
   72 h** (próxima caducidad ~1-dic): sin opción B, reenviar el join cada
   3 días.
   **Red de seguridad (28-nov-2026, commit 2b23817):** el gateway ya no falla
   en silencio — tras cada envío por Twilio verifica el estado real del SID
   (espera `NOTIFICATION_VERIFY_DELAY_MS`, 4 s por defecto) y si falló corrige
   la fila, devuelve el error al que llamó y manda un correo por Gmail a
   Samuel con el enlace del join (`NOTIFICATION_FALLBACK_EMAIL`, por defecto
   su Gmail). Cuando el sandbox vuelva a caducar, el aviso llega solo.
   - **Parche (gratis, caduca a las 72 h):** desde el WhatsApp de Samuel,
     enviar `join <código-del-sandbox>` al +1 415 523 8886. El código está en
     Console → Messaging → Try it out → Send a WhatsApp message. Ese mensaje
     además debe aparecer como entrante en `whatsapp_messages` (verifica el
     webhook).
   - **Arreglo real:** salir del sandbox — upgrade de la cuenta Trial (añadir
     saldo) y registrar un remitente de WhatsApp propio (número + aprobación
     de Meta Business). Con remitente registrado no hay join ni caducidad, y
     con plantillas aprobadas el resumen diario sale aunque la ventana de
     24 h esté cerrada. Es un paso de pago: decisión de Samuel.
   **ARREGLO REAL HECHO (28-nov-2026):** cuenta Twilio con upgrade a Full y
   remitente de WhatsApp registrado vía Meta embedded signup: número de Twilio
   de la cuenta, display name "Amazing Solutions", WABA "Amazing Solutions"
   bajo el portfolio de Meta "amazing skoolie". Estado en Console → Messaging
   → Senders → WhatsApp senders: **Online**, 80 MPS. `TWILIO_WHATSAPP_FROM`
   en Vercel apunta al número registrado (ya no al sandbox) y producción
   responde `sender_mode: "registered_sender"` (verificado vía
   `connector_status` tras el redeploy 03dd093). Ya no hay join ni caducidad
   de 72 h. Meta revisa el display name (hasta 5 días hábiles); mientras,
   quality rating sale "Unavailable" — normal en remitentes nuevos.
   **Circuito verificado el 28-nov (hora de Toronto; 29-nov UTC):** envío
   real entregado al WhatsApp de Samuel (SM696605e46214b322b21eb8ce9a072b72,
   receipt `delivered` en la base); webhooks del remitente (entrantes +
   status callback) configurados en Console → sender → Messaging Endpoint
   Configuration apuntando a `/api/whatsapp/twilio`, y un entrante de Samuel
   quedó registrado en `whatsapp_messages` (`last_inbound_at` 04:01 UTC).
   Ojo: el primer envío tras registrar dio error 63007 — el canal tarda
   unos minutos en propagarse; el reintento a los ~75 s salió bien.
   **Plantilla de respaldo (28-nov-2026, commit a147a6a):** plantilla
   `resumen_diario_samy_os` (HX5850a521b41432219653e1d7a45be152, español,
   texto con fecha {{1}} y cuerpo {{2}}) creada por Samuel a mano en Content
   Template Builder — la página se congelaba bajo la automatización del
   navegador, culpa de otra extensión de Chrome, no de Twilio — y enviada a
   aprobación de Meta. `TWILIO_CONTENT_SID` en Vercel (Production) y el
   gateway de avisos la usa solo cuando la ventana de 24 h del destinatario
   está cerrada; dentro de la ventana sigue el texto libre. Cuando Meta la
   apruebe, el resumen diario llega siempre, sin join, sin ventana.
   **Pendiente de Meta (no de nosotros):** aprobación de la plantilla y
   revisión del display name "Amazing Solutions" (hasta 5 días hábiles).
   **Actualización 30-nov/1-dic-2026:** la plantilla original nunca se envió
   a Meta ("Not Submitted"), por eso el aviso del 30-nov dio **63016** aunque
   salió como plantilla. Al enviarla, Meta la rechazó al instante por faltar
   los ejemplos de las variables (subCode 2388043). Se creó
   `resumen_diario_samy_os_v2` (HX62e1062e7768eaee8c8fa357ffe602b2) con
   ejemplos, enviada por Samuel; Meta la clasificó **Marketing** y está
   **Under Review** (verificado 1-dic). `TWILIO_CONTENT_SID` en Vercel
   Production ya apunta a la v2 (redeploy 30-nov). Además el gateway aplana
   la variable {{2}} a una línea (`templateParam`), porque WhatsApp rechaza
   variables con saltos de línea.
   **Instrucciones del complemento Samy OS:** actualizadas por Samuel en
   ChatGPT el 30-nov-2026 (texto en `docs/instrucciones-complemento-samy-os.md`).
   **Verificado 2-dic-2026:** el aviso samyprez-youtube de las 13:08 UTC
   salió con la ventana cerrada (último entrante 29-nov) y quedó `read` en
   `whatsapp_messages`. Los del 30-nov y 1-dic habían quedado `twilio_63016`.


## Copias de seguridad

- **Online:** GitHub `samyprez/samy-os`, rama `main`. Es la fuente de verdad.
- **PC:** `C:\Users\samyp\samy-os`
- Vercel despliega solo desde `main`, así que lo que está en GitHub es lo que
  está en producción.

## WordPress — borradores y publicación (29-nov-2026)

Ruta `POST /api/chatgpt/wordpress` (operationId `samyOsWordPress`, consecuente). Acciones: `list`, `preview`, `create_draft` (nunca publica), `publish`, `unpublish`, `delete_draft` (solo borradores, a la papelera).
- `publish` exige `approved: true` + `approval_hash` (cubre sitio, id, título, contenido, slug, imagen destacada y fecha de modificación). Si el borrador cambia tras la aprobación → 409 `approval_mismatch`. Tras publicar comprueba la URL pública (HTTP 200).
- Imagen destacada: solo URL https pública con dominio (sin IPs/localhost), JPEG/PNG/WebP/GIF ≤8 MB, `featured_image_alt` obligatorio. Categorías/etiquetas: solo las que ya existen (las demás se reportan, no se crean).
- SEO: amazingsolutions.ca no tiene Yoast/RankMath, así que no hay campos meta; se usa extracto + slug y `seo.issues` avisa de título >60, extracto fuera de 70–160, `<h1>`, imágenes sin alt, sin destacada, <300 palabras.
- Probado en producción: list, create_draft (creó el borrador 246024 en amazingsolutions.ca), preview (hash estable), publish sin aprobar (400), con hash falso (409), delete_draft (a la papelera), sin token (401). Publicación real probada el 30-nov-2026 con aprobación de Samuel: entrada 246026 publicada (HTTP 200 verificado), retirada a borrador (pasó a 404) y enviada a la papelera.
- Para que ChatGPT lo vea hay que re-importar el esquema (Configurar → Acciones → Importar desde URL → https://samy-os-seven.vercel.app/openapi.json).

## MCP — herramienta gestionar_wordpress y permiso de escritura (30-nov-2026)

Motivo: OpenAI retira los GPT personalizados el 11-dic-2026 y las acciones del GPT no se migran (el complemento «Samy OS» quedó solo con instrucciones). La vía que sobrevive es el MCP (`/api/mcp`), así que WordPress también está ahí.
- Nueva herramienta `gestionar_wordpress` (mismas acciones y reglas de aprobación que `/api/chatgpt/wordpress`; ambas usan `runWordPress`).
- Tercer nivel OAuth: casilla «escribir» en la pantalla de autorización (exige la clave del asistente; implica lectura). Los tokens `access_write` se firman con la clave del asistente, nunca con la de avisos (hay test de falsificación). Los tokens existentes de avisos o lectura NO pueden escribir: hay que volver a autorizar el conector marcando la casilla.
- Probado en producción con tokens de cada nivel: token de lectura → `permission_missing`; token de escritura → list, create_draft (borrador 246028, a la papelera), publish sin aprobar → `approval_required`.
- Pendiente: pasar al MCP las demás escrituras del GPT (facturas con `create_invoice`/`confirm_invoice`, correo, tareas/proyectos del Hub) y actualizar las instrucciones del complemento Samy OS para que usen estas herramientas en vez de «Acciones».

## MCP — gestionar_hub y enviar_correo (30-nov-2026)

Las demás escrituras del GPT ya están en el MCP (token de escritura). Código en `lib/server/mcp-write.ts`, tests en `tests/mcp-write-tools.test.mjs`.
- `gestionar_hub`: create_task, complete_task, create_note, create_client, update_client, create_project, update_project, add_project_note, create_event, delete_event (reutilizan `runGatewayOperation`, igual que el GPT y el dashboard) + `invoice_preview` / `invoice_confirm`.
- Facturas: `invoice_preview` no factura y devuelve `approval_hash` (cliente, monto, concepto, impuesto, vencimiento, moneda, borrador). `invoice_confirm` exige `approved:true`, `approval_hash` y `due_date`, vuelve a calcular la vista previa y rechaza con 409 `approval_mismatch` si algo cambió.
- `enviar_correo`: `preview` (no envía, da hash) y `send` (`approved:true` + hash exacto de to/cc/asunto/texto/hilo).
- Probado en producción: token de lectura → `permission_missing`; token de escritura → confirm/send sin aprobar → `approval_required`, preview de correo OK, preview de factura con cliente inexistente → lista vacía de candidatos. No se creó ningún dato real.
- Pendiente: actualizar las instrucciones del complemento «Samy OS» para usar estas herramientas; las reglas de aprobación se mantienen en el servidor.
