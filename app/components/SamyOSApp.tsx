"use client";

import { CalendarDays, ClipboardList, HeartPulse, LayoutDashboard, LogOut, Mail, Menu, NotebookPen, Plus, Search, Send, Sparkles, Store, Trash2, Users, X } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { supabase } from "@/lib/supabase";

// Todos los datos entran y salen por /api/dashboard (runGatewayOperation):
// tareas/clientes/notas viven en el Hub, eventos en Google Calendar, marcas y
// salud en las tablas personales de Samy OS. Las tablas locales clients/tasks/
// events/notes quedaron retiradas y este componente ya no las toca.

type Section = "Dashboard" | "Clientes" | "Pendientes" | "Calendario" | "Marcas" | "Notas" | "Salud" | "Email";
type Client = { id:string; company_name:string|null; contact_name:string|null; email:string|null; phone:string|null; website:string|null; status:string|null; service_interest:string|null; comments:string|null };
type Task = { id:string; title:string|null; status:string|null; client_name:string|null; progress_percent:number|null; delivery_date:string|null };
type Brand = { id:string; name:string; type:string|null; objective:string|null };
type Note = { id:string; title:string|null; content:string|null; is_urgent:boolean|null; is_pinned:boolean|null };
type EventItem = { id:string; title:string; description:string|null; starts_at:string|null; ends_at:string|null; location:string|null; link:string|null };
type Health = { id:string; entry_date:string; sleep_hours:number|null; energy_level:number|null; water_glasses:number|null; movement_minutes:number|null; mood:string|null; notes:string|null };
type EmailSummary = { id:string; thread_id:string; from:string; to:string; subject:string; date:string; snippet:string };
type EmailDetail = EmailSummary & { body:string; truncated:boolean };

const nav = [["Dashboard",LayoutDashboard],["Clientes",Users],["Pendientes",ClipboardList],["Calendario",CalendarDays],["Marcas",Store],["Notas",NotebookPen],["Salud",HeartPulse],["Email",Mail]] as const;

const STATUS_LABEL:Record<string,string> = { pending:"Pendiente", in_progress:"En progreso", monthly:"Mensual", urgent:"Urgente", completed:"Completado", delayed:"Atrasado" };
const statusLabel=(s:string|null)=>STATUS_LABEL[s??""]??(s||"—");
const TZ="America/Toronto";
const eventWhen=(e:EventItem)=>{
  if(!e.starts_at)return "Sin fecha";
  if(!e.starts_at.includes("T"))return `${e.starts_at} · Todo el día`;
  return new Date(e.starts_at).toLocaleString("es-CA",{dateStyle:"medium",timeStyle:"short",timeZone:TZ});
};

export default function SamyOSApp(){
  const [section,setSection]=useState<Section>("Dashboard");
  const [menu,setMenu]=useState(false); const [loading,setLoading]=useState(true);
  const [notice,setNotice]=useState(""); const [search,setSearch]=useState("");
  const [clients,setClients]=useState<Client[]>([]); const [tasks,setTasks]=useState<Task[]>([]);
  const [brands,setBrands]=useState<Brand[]>([]); const [notes,setNotes]=useState<Note[]>([]);
  const [events,setEvents]=useState<EventItem[]>([]); const [health,setHealth]=useState<Health[]>([]);
  const [assistant,setAssistant]=useState(""); const [reply,setReply]=useState("");

  useEffect(()=>{
    void loadAll();
    const refresh=()=>{ void loadAll(true); };
    window.addEventListener("samy-os-data-changed", refresh);
    return ()=>window.removeEventListener("samy-os-data-changed", refresh);
  },[]);

  async function callDashboard(payload:Record<string,unknown>){
    const {data:sessionData}=await supabase.auth.getSession();
    const accessToken=sessionData.session?.access_token;
    if(!accessToken){ window.location.href="/login"; throw new Error("Tu sesión expiró. Vuelve a iniciar sesión."); }
    const response=await fetch("/api/dashboard",{method:"POST",headers:{"Content-Type":"application/json",Authorization:`Bearer ${accessToken}`},body:JSON.stringify(payload)});
    const data=await response.json();
    if(!response.ok||data.ok===false)throw new Error(data.error||"Algo salió mal.");
    return data;
  }

  async function loadAll(silent=false){
    if(!silent)setLoading(true);
    try{
      const [overview,taskData,brandData,healthData]=await Promise.all([
        callDashboard({operation:"overview"}),
        callDashboard({operation:"list_tasks"}),
        callDashboard({operation:"list_brands"}),
        callDashboard({operation:"list_health"}),
      ]);
      setClients(overview.clients??[]); setNotes(overview.notes??[]); setEvents(overview.events??[]);
      setTasks(taskData.tasks??[]); setBrands(brandData.brands??[]); setHealth(healthData.health??[]);
      setNotice("");
    }catch(error){
      setNotice(error instanceof Error?error.message:"No pude cargar tus datos. Intenta recargar la página.");
    }finally{ setLoading(false); }
  }

  // Un solo camino para todas las escrituras: manda la operación al gateway,
  // muestra su mensaje y recarga en silencio para reflejar el estado real.
  async function runOperation(payload:Record<string,unknown>){
    try{
      const data=await callDashboard(payload);
      setNotice(data.message||"Guardado correctamente.");
      await loadAll(true);
    }catch(error){
      setNotice(error instanceof Error?error.message:"No pude guardar el cambio.");
    }
  }

  async function toggleTask(task:Task){
    if(task.status==="completed")await runOperation({operation:"update_project",project:task.id,status:"pending"});
    else await runOperation({operation:"complete_task",task_id:task.id});
  }

  async function removeEvent(event:EventItem){
    if(!confirm(`¿Cancelar el evento "${event.title}" en Google Calendar?`))return;
    await runOperation({operation:"delete_event",task_id:event.id});
  }

  async function logout(){ await supabase.auth.signOut(); window.location.href="/login"; }

  async function sendEmailConfirmed(input:{to:string;subject:string;body:string;cc?:string|null;reply_to_message_id?:string|null}){
    const {data:sessionData}=await supabase.auth.getSession();
    const accessToken=sessionData.session?.access_token;
    if(!accessToken)throw new Error("Tu sesión expiró. Vuelve a iniciar sesión.");
    const response=await fetch("/api/dashboard/send-email",{method:"POST",headers:{"Content-Type":"application/json",Authorization:`Bearer ${accessToken}`},body:JSON.stringify(input)});
    const data=await response.json();
    if(!response.ok||data.ok===false)throw new Error(data.error||"No se pudo enviar el correo.");
    return data;
  }

  function runAssistant(){
    const q=assistant.toLowerCase().trim(); if(!q)return;
    const active=tasks.filter(t=>t.status!=="completed");
    const salami=active.filter(t=>`${t.title??""} ${t.client_name??""}`.toLowerCase().includes("salami"));
    if(q.includes("salami"))setReply(salami.length?`Pendientes de Salami Sibao: ${salami.map(t=>t.title).join("; ")}.`:"Salami Sibao no tiene pendientes abiertos.");
    else if(q.includes("calendario")||q.includes("evento")||q.includes("hoy")){const upcoming=events.filter(e=>e.starts_at&&new Date(e.starts_at)>=new Date()).slice(0,5);setReply(upcoming.length?`Próximos eventos: ${upcoming.map(e=>`${e.title} (${eventWhen(e)})`).join("; ")}.`:"No hay eventos próximos registrados.");}
    else if(q.includes("tarea")||q.includes("pendiente"))setReply(`Tienes ${active.length} pendientes: ${active.slice(0,6).map(t=>t.title).join("; ")}.`);
    else if(q.includes("cliente"))setReply(`Tienes ${clients.length} clientes: ${clients.map(c=>c.company_name).filter(Boolean).join(", ")}.`);
    else if(q.includes("nota"))setReply(`Tienes ${notes.length} notas en el tablero del Hub.`);
    else setReply("Puedo consultar clientes, pendientes, calendario, notas y Salami Sibao.");
  }

  const q=search.toLowerCase();
  const visibleClients=useMemo(()=>clients.filter(c=>`${c.company_name??""} ${c.contact_name??""} ${c.service_interest??""}`.toLowerCase().includes(q)),[clients,q]);
  const visibleTasks=useMemo(()=>tasks.filter(t=>`${t.title??""} ${t.client_name??""} ${statusLabel(t.status)}`.toLowerCase().includes(q)),[tasks,q]);
  const pending=tasks.filter(t=>t.status!=="completed");

  if(loading)return <main className="grid min-h-screen place-items-center bg-[#090b10] text-zinc-300">Cargando Samy OS…</main>;
  return <main className="min-h-screen bg-[#090b10] text-zinc-100"><div className="flex min-h-screen">
    {menu&&<button className="fixed inset-0 z-30 bg-black/70 lg:hidden" onClick={()=>setMenu(false)}/>}
    <aside className={`fixed inset-y-0 z-40 flex w-72 flex-col border-r border-white/10 bg-[#0d1017] transition-transform lg:static lg:translate-x-0 ${menu?"translate-x-0":"-translate-x-full"}`}>
      <div className="flex h-20 items-center justify-between border-b border-white/10 px-6"><div className="flex items-center gap-3"><div className="grid h-10 w-10 place-items-center rounded-2xl bg-gradient-to-br from-violet-500 to-cyan-400"><Sparkles size={20}/></div><div><b>Samy OS</b><p className="text-xs text-zinc-500">Centro de operaciones</p></div></div><button className="lg:hidden" onClick={()=>setMenu(false)}><X/></button></div>
      <nav className="flex-1 space-y-1 p-4">{nav.map(([name,Icon])=><button key={name} onClick={()=>{setSection(name);setMenu(false)}} className={`flex w-full items-center gap-3 rounded-xl px-4 py-3 text-sm ${section===name?"bg-white/10":"text-zinc-400 hover:bg-white/5"}`}><Icon size={19}/>{name}</button>)}</nav>
      <button onClick={logout} className="m-4 flex items-center justify-center gap-2 rounded-xl border border-white/10 p-3 text-sm"><LogOut size={17}/>Cerrar sesión</button>
    </aside>
    <section className="min-w-0 flex-1"><header className="sticky top-0 z-20 flex h-20 items-center gap-4 border-b border-white/10 bg-[#090b10]/90 px-4 backdrop-blur sm:px-8"><button className="lg:hidden" onClick={()=>setMenu(true)}><Menu/></button><div className="flex-1"><p className="text-xs uppercase tracking-[.2em] text-violet-400">Samy OS v1.0</p><h1 className="text-xl font-semibold">{section}</h1></div><label className="hidden max-w-sm flex-1 items-center gap-2 rounded-xl border border-white/10 bg-white/[.04] px-4 py-2 sm:flex"><Search size={17}/><input value={search} onChange={e=>setSearch(e.target.value)} placeholder="Buscar" className="w-full bg-transparent outline-none"/></label></header>
      <div className="mx-auto max-w-7xl space-y-6 p-4 sm:p-8">{notice&&<div className="rounded-xl border border-violet-400/20 bg-violet-500/10 p-3 text-sm">{notice}</div>}
        {section==="Dashboard"&&<Dashboard clients={clients.length} pending={pending.length} notes={notes.length} events={events.length} tasks={pending} assistant={assistant} setAssistant={setAssistant} reply={reply} run={runAssistant} toggle={toggleTask}/>}
        {section==="Clientes"&&<Clients items={visibleClients} add={(p:any)=>void runOperation({operation:"create_client",...p})}/>}
        {section==="Pendientes"&&<Tasks items={visibleTasks} add={(p:any)=>void runOperation({operation:"create_task",...p})} toggle={toggleTask}/>}
        {section==="Calendario"&&<Events items={events} add={(p:any)=>void runOperation({operation:"create_event",...p})} remove={removeEvent}/>}
        {section==="Marcas"&&<Brands items={brands} add={(p:any)=>void runOperation({operation:"create_brand",...p})}/>}
        {section==="Notas"&&<Notes items={notes} add={(p:any)=>void runOperation({operation:"create_note",...p})}/>}
        {section==="Salud"&&<HealthView items={health} add={(p:any)=>void runOperation({operation:"create_health",...p})}/>}
        {section==="Email"&&<EmailSection call={callDashboard} send={sendEmailConfirmed} notify={setNotice}/>}
      </div></section>
  </div></main>;
}

const card="rounded-2xl border border-white/10 bg-white/[.035] p-5"; const input="rounded-xl border border-white/10 bg-black/25 px-3 py-2.5 outline-none focus:border-violet-400"; const btn="inline-flex items-center justify-center gap-2 rounded-xl bg-violet-500 px-4 py-2.5 font-semibold hover:bg-violet-400";
function Dashboard(p:any){return <><section className="rounded-3xl border border-white/10 bg-gradient-to-br from-violet-500/20 via-[#111520] to-cyan-400/10 p-8"><h2 className="text-3xl font-semibold">Buenas, Samy. El sistema central está activo.</h2><p className="mt-3 text-zinc-400">Clientes y tareas del Hub, Google Calendar, marcas, notas y salud en un solo lugar.</p></section><section className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">{[["Clientes",p.clients,Users],["Pendientes",p.pending,ClipboardList],["Eventos",p.events,CalendarDays],["Notas",p.notes,NotebookPen]].map(([l,v,I]:any)=><article className={card} key={l}><I className="text-violet-300"/><p className="mt-5 text-zinc-500">{l}</p><p className="text-3xl font-semibold">{v}</p></article>)}</section><section className="grid gap-6 xl:grid-cols-2"><article className={card}><h3 className="text-xl font-semibold">Próximas acciones</h3><div className="mt-4 space-y-2">{p.tasks.slice(0,6).map((t:Task)=><Row key={t.id} title={t.title??"(sin título)"} sub={`${t.client_name??"General"} · ${statusLabel(t.status)}`} action={<button onClick={()=>p.toggle(t)} className="text-sm text-violet-300">Completar</button>}/>)}{!p.tasks.length&&<p className="text-zinc-500">No hay tareas abiertas en el Hub.</p>}</div></article><article className={card}><h3 className="text-xl font-semibold">Pregúntale a Samy OS</h3><textarea value={p.assistant} onChange={(e:any)=>p.setAssistant(e.target.value)} className={`${input} mt-4 min-h-28 w-full`} placeholder="Muéstrame los pendientes de Salami Sibao"/><button onClick={p.run} className={`${btn} mt-3 w-full`}><Sparkles size={17}/>Consultar</button>{p.reply&&<p className="mt-4 rounded-xl bg-black/25 p-4 text-sm leading-6">{p.reply}</p>}</article></section></>}
function FormBox({children}:{children:React.ReactNode}){return <div className={`${card} grid gap-3 md:grid-cols-2`}>{children}</div>}
function Row({title,sub,action}:{title:string;sub:string;action?:React.ReactNode}){return <div className="flex items-center gap-3 rounded-xl border border-white/5 bg-black/20 p-4"><div className="min-w-0 flex-1"><p className="font-medium">{title}</p><p className="truncate text-sm text-zinc-500">{sub}</p></div>{action}</div>}
function Delete({onClick}:{onClick:()=>void}){return <button onClick={onClick} className="rounded-lg p-2 text-zinc-500 hover:bg-red-500/10 hover:text-red-300"><Trash2 size={17}/></button>}
function Clients({items,add}:any){const [name,setName]=useState("");const [contact,setContact]=useState("");return <><FormBox><input className={input} placeholder="Nombre del cliente" value={name} onChange={e=>setName(e.target.value)}/><input className={input} placeholder="Contacto (email o teléfono)" value={contact} onChange={e=>setContact(e.target.value)}/><button className={`${btn} md:col-span-2`} onClick={()=>{if(name.trim()){add({name:name.trim(),contact:contact.trim()||null});setName("");setContact("")}}}><Plus size={17}/>Nuevo cliente</button></FormBox><div className="grid gap-4 lg:grid-cols-2">{items.map((c:Client)=><article className={card} key={c.id}><h3 className="text-lg font-semibold">{c.company_name??"(sin nombre)"}</h3><p className="text-sm text-zinc-500">{c.contact_name??"Sin contacto asignado"}</p><p className="mt-4 text-sm">Contacto: {c.email??c.phone??"—"}</p><p className="mt-2 text-sm">Servicio: {c.service_interest??"—"}</p><p className="mt-2 text-sm text-zinc-400">{c.comments??"Sin comentarios"}</p></article>)}{!items.length&&<p className="text-zinc-500">No hay clientes en el Hub.</p>}</div></>}
function Tasks({items,add,toggle}:any){const [title,setTitle]=useState("");const [area,setArea]=useState("");return <><FormBox><input className={input} placeholder="Nueva tarea" value={title} onChange={e=>setTitle(e.target.value)}/><input className={input} placeholder="Cliente o área" value={area} onChange={e=>setArea(e.target.value)}/><button className={`${btn} md:col-span-2`} onClick={()=>{if(title.trim()){add({title:title.trim(),related_to:area.trim()||null});setTitle("");setArea("")}}}><Plus size={17}/>Crear tarea</button></FormBox><div className={card}>{items.map((t:Task)=><Row key={t.id} title={t.title??"(sin título)"} sub={`${t.client_name??"General"} · ${statusLabel(t.status)}${t.delivery_date?` · Entrega ${t.delivery_date}`:""}`} action={<button onClick={()=>toggle(t)} className="px-3 text-sm text-violet-300">{t.status==="completed"?"Reabrir":"Completar"}</button>}/>)}{!items.length&&<p className="text-zinc-500">No hay tareas en el Hub.</p>}</div></>}
function Events({items,add,remove}:any){const [title,setTitle]=useState("");const [date,setDate]=useState("");const [location,setLocation]=useState("");return <><FormBox><input className={input} placeholder="Evento" value={title} onChange={e=>setTitle(e.target.value)}/><input className={input} type="datetime-local" value={date} onChange={e=>setDate(e.target.value)}/><input className={`${input} md:col-span-2`} placeholder="Lugar" value={location} onChange={e=>setLocation(e.target.value)}/><button className={`${btn} md:col-span-2`} onClick={()=>{if(title&&date){add({title,starts_at:new Date(date).toISOString(),location:location||null});setTitle("");setDate("");setLocation("")}}}><Plus size={17}/>Crear evento</button></FormBox><div className={card}>{items.length?items.map((e:EventItem)=><Row key={e.id} title={e.title} sub={`${eventWhen(e)} · ${e.location??"Sin lugar"}`} action={<Delete onClick={()=>remove(e)}/>}/>):<p className="text-zinc-500">No hay eventos próximos en Google Calendar.</p>}</div></>}
function Brands({items,add}:any){const [name,setName]=useState("");const [objective,setObjective]=useState("");return <><FormBox><input className={input} placeholder="Marca" value={name} onChange={e=>setName(e.target.value)}/><input className={input} placeholder="Objetivo" value={objective} onChange={e=>setObjective(e.target.value)}/><button className={`${btn} md:col-span-2`} onClick={()=>{if(name){add({name:name.trim(),objective:objective.trim()||null});setName("");setObjective("")}}}><Plus size={17}/>Crear marca</button></FormBox><div className="grid gap-4 md:grid-cols-3">{items.map((b:Brand)=><article className={card} key={b.id}><Store className="text-cyan-300"/><h3 className="mt-4 font-semibold">{b.name}</h3><p className="text-sm text-zinc-500">{b.type}</p><p className="mt-3 text-sm">{b.objective}</p></article>)}{!items.length&&<p className="text-zinc-500">No hay marcas registradas.</p>}</div></>}
function Notes({items,add}:any){const [body,setBody]=useState("");const [title,setTitle]=useState("");return <><FormBox><textarea className={`${input} min-h-24 md:col-span-2`} placeholder="Escribe una nota" value={body} onChange={e=>setBody(e.target.value)}/><input className={input} placeholder="Título (opcional)" value={title} onChange={e=>setTitle(e.target.value)}/><button className={btn} onClick={()=>{if(body.trim()){add({body:body.trim(),title:title.trim()||null});setBody("");setTitle("")}}}><Plus size={17}/>Guardar nota</button></FormBox><div className="grid gap-4 md:grid-cols-2">{items.map((n:Note)=><article className={card} key={n.id}>{(n.is_urgent||n.is_pinned)&&<p className="mb-2 text-xs font-semibold uppercase tracking-wide text-amber-300">{n.is_urgent?"Urgente":"Fijada"}</p>}{n.title&&<h3 className="mb-2 font-semibold">{n.title}</h3>}<p className="whitespace-pre-wrap">{n.content}</p></article>)}{!items.length&&<p className="text-zinc-500">No hay notas en el tablero del Hub.</p>}</div></>}
function HealthView({items,add}:any){const [sleep,setSleep]=useState("");const [energy,setEnergy]=useState("");const [mood,setMood]=useState("");const [notes,setNotes]=useState("");return <><FormBox><input className={input} type="number" step="0.5" placeholder="Horas de sueño" value={sleep} onChange={e=>setSleep(e.target.value)}/><input className={input} type="number" min="1" max="10" placeholder="Energía 1-10" value={energy} onChange={e=>setEnergy(e.target.value)}/><input className={input} placeholder="Ánimo" value={mood} onChange={e=>setMood(e.target.value)}/><input className={input} placeholder="Notas" value={notes} onChange={e=>setNotes(e.target.value)}/><button className={`${btn} md:col-span-2`} onClick={()=>{add({sleep_hours:sleep?Number(sleep):null,energy_level:energy?Number(energy):null,mood:mood||null,notes:notes||null});setSleep("");setEnergy("");setMood("");setNotes("")}}><Plus size={17}/>Registrar salud</button></FormBox><div className={card}>{items.length?items.map((h:Health)=><Row key={h.id} title={h.entry_date} sub={`Sueño: ${h.sleep_hours??"—"}h · Energía: ${h.energy_level??"—"}/10 · Ánimo: ${h.mood??"—"}`}/>):<p className="text-zinc-500">No hay registros de salud.</p>}</div></>}

type ComposeState = { to:string; subject:string; body:string; cc:string; reply_to_message_id:string|null };
const emptyCompose:ComposeState = { to:"", subject:"", body:"", cc:"", reply_to_message_id:null };

function EmailSection({call,send,notify}:{call:(payload:Record<string,unknown>)=>Promise<any>; send:(input:any)=>Promise<any>; notify:(msg:string)=>void}){
  const [query,setQuery]=useState("");
  const [results,setResults]=useState<EmailSummary[]>([]);
  const [searching,setSearching]=useState(false);
  const [searched,setSearched]=useState(false);
  const [selected,setSelected]=useState<EmailDetail|null>(null);
  const [reading,setReading]=useState(false);
  const [composing,setComposing]=useState(false);
  const [sending,setSending]=useState(false);
  const [form,setForm]=useState<ComposeState>(emptyCompose);

  async function runSearch(){
    setSearching(true); setSearched(true); setSelected(null);
    try{
      const data=await call({operation:"search_email",query,limit:15});
      setResults(data.emails??[]);
    }catch(error){
      notify(error instanceof Error?error.message:"No pude buscar los correos.");
    }finally{ setSearching(false); }
  }

  async function openEmail(id:string){
    setReading(true);
    try{
      const data=await call({operation:"read_email",message_id:id});
      setSelected(data.email);
    }catch(error){
      notify(error instanceof Error?error.message:"No pude abrir ese correo.");
    }finally{ setReading(false); }
  }

  function startReply(){
    if(!selected)return;
    const fromAddress=selected.from.match(/<([^>]+)>/)?.[1]??selected.from;
    setForm({ to:fromAddress, subject:selected.subject, body:"", cc:"", reply_to_message_id:selected.id });
    setComposing(true);
  }

  function startCompose(){
    setForm(emptyCompose);
    setComposing(true);
  }

  async function handleSend(){
    if(!form.to.trim()||!form.subject.trim()||!form.body.trim()){ notify("Falta destinatario, asunto o el cuerpo del correo."); return; }
    const ok=confirm(`¿Enviar este correo?\n\nPara: ${form.to}\nAsunto: ${form.subject}\n\n${form.body.slice(0,200)}${form.body.length>200?"…":""}`);
    if(!ok)return;
    setSending(true);
    try{
      const data=await send({ to:form.to.trim(), subject:form.subject.trim(), body:form.body, cc:form.cc.trim()||null, reply_to_message_id:form.reply_to_message_id });
      notify(data.message||"Correo enviado.");
      setComposing(false); setForm(emptyCompose);
    }catch(error){
      notify(error instanceof Error?error.message:"No pude enviar el correo.");
    }finally{ setSending(false); }
  }

  return <div className="grid gap-6 xl:grid-cols-[1.1fr_1fr]">
    <div className="space-y-4">
      <div className={`${card} flex gap-3`}>
        <input className={`${input} flex-1`} placeholder="Buscar correos (remitente, asunto, tema)" value={query} onChange={e=>setQuery(e.target.value)} onKeyDown={e=>{if(e.key==="Enter")void runSearch();}}/>
        <button className={btn} onClick={()=>void runSearch()} disabled={searching}><Search size={17}/>{searching?"Buscando…":"Buscar"}</button>
      </div>
      <button className={`${btn} w-full`} onClick={startCompose}><Plus size={17}/>Redactar correo nuevo</button>
      <div className={card}>
        {!searched&&<p className="text-zinc-500">Busca por remitente, asunto o tema — o deja el campo vacío y busca para ver tus correos más recientes.</p>}
        {searched&&!searching&&!results.length&&<p className="text-zinc-500">No encontré correos con esa búsqueda.</p>}
        <div className="space-y-2">
          {results.map(email=>(
            <button key={email.id} onClick={()=>void openEmail(email.id)} className={`block w-full rounded-xl border border-white/5 bg-black/20 p-4 text-left hover:border-violet-400/40 ${selected?.id===email.id?"border-violet-400/60":""}`}>
              <p className="truncate font-medium">{email.subject||"(sin asunto)"}</p>
              <p className="truncate text-sm text-zinc-500">{email.from}</p>
              <p className="mt-1 truncate text-sm text-zinc-600">{email.snippet}</p>
            </button>
          ))}
        </div>
      </div>
    </div>

    <div className="space-y-4">
      {reading&&<div className={card}><p className="text-zinc-500">Abriendo correo…</p></div>}
      {!reading&&selected&&(
        <div className={card}>
          <h3 className="text-lg font-semibold">{selected.subject||"(sin asunto)"}</h3>
          <p className="mt-2 text-sm text-zinc-500">De: {selected.from}</p>
          <p className="text-sm text-zinc-500">Para: {selected.to}</p>
          <p className="text-sm text-zinc-600">{selected.date}</p>
          <p className="mt-4 whitespace-pre-wrap text-sm leading-6">{selected.body}</p>
          {selected.truncated&&<p className="mt-2 text-xs text-zinc-500">(mensaje truncado)</p>}
          <button className={`${btn} mt-4`} onClick={startReply}><Mail size={17}/>Responder</button>
        </div>
      )}
      {!reading&&!selected&&!composing&&<div className={card}><p className="text-zinc-500">Selecciona un correo de la lista para leerlo aquí.</p></div>}

      {composing&&(
        <div className={card}>
          <h3 className="text-lg font-semibold">{form.reply_to_message_id?"Responder correo":"Correo nuevo"}</h3>
          <div className="mt-4 space-y-3">
            <input className={`${input} w-full`} placeholder="Para" value={form.to} onChange={e=>setForm(f=>({...f,to:e.target.value}))}/>
            <input className={`${input} w-full`} placeholder="CC (opcional)" value={form.cc} onChange={e=>setForm(f=>({...f,cc:e.target.value}))}/>
            <input className={`${input} w-full`} placeholder="Asunto" value={form.subject} onChange={e=>setForm(f=>({...f,subject:e.target.value}))}/>
            <textarea className={`${input} min-h-40 w-full`} placeholder="Escribe tu correo…" value={form.body} onChange={e=>setForm(f=>({...f,body:e.target.value}))}/>
          </div>
          <div className="mt-4 flex gap-3">
            <button className={btn} onClick={()=>void handleSend()} disabled={sending}><Send size={17}/>{sending?"Enviando…":"Enviar (te voy a pedir confirmación)"}</button>
            <button className="rounded-xl border border-white/10 px-4 py-2.5 text-sm text-zinc-400 hover:bg-white/5" onClick={()=>{setComposing(false);setForm(emptyCompose);}}>Cancelar</button>
          </div>
        </div>
      )}
    </div>
  </div>;
}
