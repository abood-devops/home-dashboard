// Bin lookup service for the home dashboard (Cloudflare Worker, free plan).
// It does what a browser cannot: asks North Tyneside Council's public website for the
// addresses at a postcode, and for the collection dates at one address (UPRN).
// Routes: /addresses?postcode=NE28 9UE, /schedule?uprn=123456789, /thermo (Smart Life thermostat)
// Nothing is stored or logged by this code.

const BASE = "https://www.northtyneside.gov.uk";
const PAGE = BASE + "/waste-collection-schedule";
const UA = "Mozilla/5.0 (compatible; HomeDashboard/1.0; personal use)";
const PC = /^[A-Z]{1,2}\d[A-Z\d]?\s*\d[A-Z]{2}$/i;

const cors = env => ({
  "Access-Control-Allow-Origin": (env && env.ALLOW_ORIGIN) || "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "content-type, x-key",
  "Vary": "Origin"
});
const reply = (obj, status, env, maxAge) => new Response(JSON.stringify(obj), {
  status, headers: { ...cors(env), "content-type": "application/json", "cache-control": "public, max-age=" + (maxAge || 0) }
});

const decode = s => s.replace(/&amp;/g, "&").replace(/&#0?39;|&apos;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&nbsp;/g, " ").replace(/\s+/g, " ").trim();
const textOf = h => decode(h.replace(/<[^>]*>/g, " "));
const attr = (tag, name) => { const m = new RegExp("\\b" + name + "\\s*=\\s*(?:\"([^\"]*)\"|'([^']*)')", "i").exec(tag); return m ? decode(m[1] != null ? m[1] : m[2]) : ""; };

function keepCookies(res, jar) { (res.headers.getSetCookie ? res.headers.getSetCookie() : []).forEach(c => { const kv = c.split(";")[0]; jar[kv.split("=")[0]] = kv; }); }
const cookieOf = jar => Object.values(jar).join("; ");

export function findPostcodeForm(html) {
  const forms = html.match(/<form\b[\s\S]*?<\/form>/gi) || [];
  for (const f of forms) {
    const inputs = (f.match(/<input\b[^>]*>/gi) || []).map(t => ({ name: attr(t, "name"), id: attr(t, "id"), type: (attr(t, "type") || "text").toLowerCase(), value: attr(t, "value"), checked: /\bchecked\b/i.test(t) }));
    const pc = inputs.find(i => /postcode/i.test(i.name + " " + i.id));
    if (!pc) continue;
    const open = f.match(/<form\b[^>]*>/i)[0];
    return { action: attr(open, "action"), method: (attr(open, "method") || "get").toLowerCase(), pcName: pc.name, inputs: inputs.filter(i => i.name && i.name !== pc.name && !["checkbox", "radio"].includes(i.type) || (i.checked && i.name)) };
  }
  return null;
}

export function parseAddresses(html) {
  const out = [], seen = new Set();
  const add = (uprn, address) => { if (uprn && address && !seen.has(uprn)) { seen.add(uprn); out.push({ uprn, address }); } };
  for (const m of html.matchAll(/<a\b[^>]*href="[^"]*waste-collection-schedule\/view\/(\d+)[^"]*"[^>]*>([\s\S]*?)<\/a>/gi)) add(m[1], textOf(m[2]));
  for (const m of html.matchAll(/<option\b[^>]*value="(\d{5,})"[^>]*>([\s\S]*?)<\/option>/gi)) add(m[1], textOf(m[2]));
  return out;
}

export function parseSchedule(html) {
  const items = [];
  for (const m of html.matchAll(/<li\b[^>]*class="[^"]*waste-collection__day[^"]*"[^>]*>([\s\S]*?)<\/li>/gi)) {
    const b = m[1], d = /datetime="(\d{4}-\d\d-\d\d)"/.exec(b), t = /waste-collection__day--type[^>]*>([^<]*)/.exec(b), c = /waste-collection__day--colour[^>]*>([^<]*)/.exec(b);
    if (d) items.push({ date: d[1], type: t ? decode(t[1]) : "", colour: c ? decode(c[1]) : "", holiday: /public holiday|bank holiday/i.test(b) });
  }
  return items.sort((a, b) => a.date < b.date ? -1 : a.date > b.date ? 1 : 0);
}

async function get(url, jar, extra) {
  let res = await fetch(url, { redirect: "manual", ...extra, headers: { "user-agent": UA, cookie: cookieOf(jar), ...(extra && extra.headers) } });
  for (let i = 0; i < 5 && res.status >= 300 && res.status < 400 && res.headers.get("location"); i++) {
    keepCookies(res, jar);
    res = await fetch(new URL(res.headers.get("location"), url), { redirect: "manual", headers: { "user-agent": UA, cookie: cookieOf(jar) } });
  }
  keepCookies(res, jar);
  return res;
}

async function addresses(postcode) {
  const jar = {};
  const first = await get(PAGE, jar);
  const form = findPostcodeForm(await first.text());
  if (!form) throw new Error("Could not find the postcode form on the council page");
  const fields = new URLSearchParams();
  form.inputs.forEach(i => fields.set(i.name, i.value));
  fields.set(form.pcName, postcode);
  const action = new URL(form.action || PAGE, PAGE);
  let res;
  if (form.method === "post") res = await get(action, jar, { method: "POST", body: fields, headers: { "content-type": "application/x-www-form-urlencoded", referer: PAGE } });
  else { action.search = fields.toString(); res = await get(action, jar); }
  return parseAddresses(await res.text());
}

async function schedule(uprn) {
  const res = await get(PAGE + "/view/" + uprn, {});
  if (!res.ok) throw new Error("Council page returned " + res.status);
  const items = parseSchedule(await res.text());
  if (!items.length) throw new Error("No collection schedule found for that address");
  return items;
}


/* ---------- Tuya (Smart Life) thermostat ----------
   Needs three Worker settings (Settings > Variables and Secrets):
   TUYA_ID (Access ID), TUYA_SECRET (Access Secret, as a Secret), TUYA_DEVICE (device id).
   Optional TUYA_HOST, default https://openapi.tuyaeu.com (Central Europe). */
const hex = buf => [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, "0")).join("");
const sha256 = async s => hex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)));
async function hmac(key, msg) {
  const k = await crypto.subtle.importKey("raw", new TextEncoder().encode(key), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return hex(await crypto.subtle.sign("HMAC", k, new TextEncoder().encode(msg))).toUpperCase();
}
async function tuya(env, path, token, body) {
  const host = env.TUYA_HOST || "https://openapi.tuyaeu.com", t = String(Date.now()), nonce = crypto.randomUUID();
  const bs = body ? JSON.stringify(body) : "";
  const str = [body ? "POST" : "GET", await sha256(bs), "", path].join("\n");
  const sign = await hmac(env.TUYA_SECRET, env.TUYA_ID + (token || "") + t + nonce + str);
  const r = await fetch(host + path, { method: body ? "POST" : "GET", ...(body ? { body: bs } : {}), headers: { client_id: env.TUYA_ID, sign, t, sign_method: "HMAC-SHA256", nonce, ...(body ? { "content-type": "application/json" } : {}), ...(token ? { access_token: token } : {}) } });
  const j = await r.json(); if (!j.success) throw new Error("Tuya: " + (j.msg || j.code || r.status)); return j.result;
}
async function diagnose(env) {
  const out = {};
  for (const host of ["https://openapi.tuyaeu.com", "https://openapi-weaz.tuyaeu.com", "https://openapi.tuyaus.com", "https://openapi-ueaz.tuyaus.com", "https://openapi.tuyain.com"]) {
    const e2 = { ...env, TUYA_HOST: host };
    try { const tok = (await tuya(e2, "/v1.0/token?grant_type=1")).access_token;
      try { const st = await tuya(e2, "/v1.0/devices/" + env.TUYA_DEVICE + "/status", tok); out[host] = "DEVICE OK: " + st.length + " readings"; }
      catch (e) { out[host] = "token ok, device: " + String(e.message || e).slice(0, 90); }
    } catch (e) { out[host] = "token: " + String(e.message || e).slice(0, 90); }
  }
  return out;
}
async function thermostat(env) {
  if (!env.TUYA_ID || !env.TUYA_SECRET || !env.TUYA_DEVICE) throw new Error("Tuya settings are not added to the Worker yet");
  const tok = (await tuya(env, "/v1.0/token?grant_type=1")).access_token, id = env.TUYA_DEVICE;
  const [status, spec, info, shadow] = await Promise.all([
    tuya(env, "/v1.0/devices/" + id + "/status", tok),
    tuya(env, "/v1.0/devices/" + id + "/specifications", tok).catch(() => null),
    tuya(env, "/v1.0/devices/" + id, tok).catch(() => null),
    tuya(env, "/v2.0/cloud/thing/" + id + "/shadow/properties", tok).catch(() => null)
  ]);
  const scale = {}; ((spec && (spec.status || []).concat(spec.functions || [])) || []).forEach(d => { try { const v = JSON.parse(d.values); if (v.scale != null) scale[d.code] = v.scale; } catch (e) {} });
  const val = {}; status.forEach(x => { val[x.code] = typeof x.value === "number" && scale[x.code] ? x.value / Math.pow(10, scale[x.code]) : x.value; });
  ((shadow && shadow.properties) || []).forEach(p => { if (p.code === "work_state" || p.code === "graph_valve_state") val[p.code] = p.value; });
  const ws = val.work_state, gv = val.graph_valve_state;
  const heating = ws != null ? ws !== "close" : (typeof gv === "boolean" ? gv : null);
  const pick = (...c) => { for (const k of c) if (val[k] != null) return val[k]; return null; };
  return {
    online: info ? !!info.online : null, name: info ? info.name : null,
    current: pick("temp_current", "va_temperature", "temp_indoor"), target: pick("temp_set", "target_temp"),
    humidity: pick("humidity_value", "va_humidity"), state: pick("work_state", "mode"), heating, on: pick("switch"),
    raw: val, at: new Date().toISOString()
  };
}

/* ---------- Met Office weather warnings (public RSS, per region) ---------- */
const MO_REGIONS = new Set(["NE","NW","YH","EM","WM","EE","SW","SE","UK","LE","DG","SS","WA","NI","SH","ST","OS","EA","BR"]);
async function alerts(region, raw) {
  const r = await fetch("https://www.metoffice.gov.uk/public/data/PWSCache/WarningsRSS/Region/" + region, { headers: { "user-agent": UA, accept: "application/rss+xml,text/xml,*/*" } });
  if (!r.ok) throw new Error("Met Office feed " + r.status);
  const xml = await r.text();
  if (raw) return { raw: xml.slice(0, 6000) };
  const tag = (s, t) => { const m = new RegExp("<" + t + "[^>]*>([\\s\\S]*?)</" + t + ">", "i").exec(s); return m ? m[1].replace(/<!\[CDATA\[|\]\]>/g, "").replace(/<[^>]+>/g, " ").replace(/&amp;/g, "&").replace(/\s+/g, " ").trim() : ""; };
  const items = [];
  (xml.match(/<item[\s\S]*?<\/item>/gi) || []).forEach(it => {
    const title = tag(it, "title"), lv = /(yellow|amber|red)/i.exec(title);
    if (!lv || !/warning/i.test(title)) return;
    items.push({ level: lv[1].toLowerCase(), title, text: tag(it, "description").slice(0, 300), link: tag(it, "link") });
  });
  return { fetched: new Date().toISOString(), items };
}

/* ---------- Heating schedule (runs here, so it works with the tablet off) ----------
   Needs: a KV namespace bound as HEAT, a secret CTRL_KEY (your PIN), and a Cron Trigger every 5 minutes.
   While the schedule is on, the thermostat is kept in manual mode and this code sets the target
   temperature. Turn it off and the thermostat goes back to its own auto programme. */
const DEF_SCHED = {
  on: false,
  wd: [{ t: "06:30", c: 21 }, { t: "08:30", c: 17 }, { t: "15:30", c: 20 }, { t: "22:00", c: 16 }],
  we: [{ t: "07:30", c: 21 }, { t: "22:30", c: 16 }],
  boost: null
};
async function loadSched(env) {
  if (!env.HEAT) throw new Error("Storage (KV binding HEAT) is not set up yet");
  const j = await env.HEAT.get("sched", "json");
  return { ...DEF_SCHED, ...(j || {}) };
}
function londonNow(d) {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London", weekday: "short", hour: "2-digit", minute: "2-digit", hour12: false }).formatToParts(d || new Date()).map(x => [x.type, x.value]));
  const dow = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(p.weekday);
  return { dow, min: (+p.hour % 24) * 60 + +p.minute };
}
const toMin = t => +t.slice(0, 2) * 60 + +t.slice(3, 5);
function wantedTemp(s, now) {
  const list = dow => (dow === 0 || dow === 6 ? s.we : s.wd).slice().sort((a, b) => toMin(a.t) - toMin(b.t));
  const today = list(now.dow).filter(e => toMin(e.t) <= now.min);
  if (today.length) return today[today.length - 1].c;
  const prev = list((now.dow + 6) % 7);
  return prev.length ? prev[prev.length - 1].c : null;
}
function cleanSched(x) {
  const row = r => (Array.isArray(r) ? r : []).slice(0, 24).map(e => ({ t: /^([01]\d|2[0-3]):[0-5]\d$/.test(e && e.t) ? e.t : null, c: Math.min(30, Math.max(5, Math.round(+e.c))) })).filter(e => e.t && isFinite(e.c));
  return { on: !!x.on, wd: row(x.wd), we: row(x.we), boost: x.boost && x.boost.until > Date.now() ? { until: +x.boost.until, c: Math.min(30, Math.max(5, Math.round(+x.boost.c))) } : null };
}
async function tuyaSend(env, cmds) {
  const tok = (await tuya(env, "/v1.0/token?grant_type=1")).access_token, id = env.TUYA_DEVICE;
  const spec = await tuya(env, "/v1.0/devices/" + id + "/specifications", tok).catch(() => null);
  const defs = {}; ((spec && spec.functions) || []).forEach(d => { try { defs[d.code] = JSON.parse(d.values); } catch (e) {} });
  const commands = cmds.map(c => {
    if (c.code === "temp_set") { const sc = (defs.temp_set && defs.temp_set.scale) || 0; return { code: "temp_set", value: Math.round(c.value * Math.pow(10, sc)) }; }
    return c;
  });
  return tuya(env, "/v1.0/devices/" + id + "/commands", tok, { commands });
}
async function heatTick(env, force) {
  const s = await loadSched(env);
  if (!s.on) return { skipped: "schedule is off" };
  const now = londonNow(), boost = s.boost && s.boost.until > Date.now() ? s.boost : null;
  const want = boost ? boost.c : wantedTemp(s, now);
  if (want == null) return { skipped: "nothing to set" };
  const t = await thermostat(env), cmds = [];
  if (t.raw.switch === false) cmds.push({ code: "switch", value: true });
  if (t.raw.mode !== "manual") cmds.push({ code: "mode", value: "manual" });
  if (t.target !== want || force) cmds.push({ code: "temp_set", value: want });
  if (boost == null && s.boost) { s.boost = null; await env.HEAT.put("sched", JSON.stringify(s)); }
  if (cmds.length) await tuyaSend(env, cmds);
  return { want, sent: cmds.map(c => c.code), had: t.target, mode: t.raw.mode };
}
async function heatTickLogged(env, force) {
  let r;
  try { r = await heatTick(env, force); } catch (e) { r = { error: String(e.message || e) }; }
  try { if (env.HEAT) await env.HEAT.put("last", JSON.stringify({ at: new Date().toISOString(), ...r })); } catch (e) {}
  return r;
}
async function heatingState(env) {
  const s = await loadSched(env), now = londonNow(), boost = s.boost && s.boost.until > Date.now() ? s.boost : null;
  return { schedule: { ...s, boost }, wanted: s.on ? (boost ? boost.c : wantedTemp(s, now)) : null, last: await env.HEAT.get("last", "json") };
}
async function heatingAction(env, req) {
  if (!env.CTRL_KEY) return [{ error: "Control PIN (CTRL_KEY) is not set on the Worker" }, 403];
  const b = await req.json().catch(() => ({}));
  if (!(req.headers.get("x-key") === env.CTRL_KEY)) return [{ error: "Wrong PIN" }, 401];
  const s = await loadSched(env);
  if (b.action === "save") {
    const n = cleanSched({ ...b.schedule, boost: s.boost });
    await env.HEAT.put("sched", JSON.stringify(n));
    if (n.on) { const r = await heatTickLogged(env, true); if (r.error) throw new Error(r.error); }
    else if (s.on) await tuyaSend(env, [{ code: "mode", value: "auto" }]);
  } else if (b.action === "boost") {
    const c = Math.min(30, Math.max(5, Math.round(+b.c))), mins = Math.min(480, Math.max(10, Math.round(+b.mins || 60)));
    s.boost = { until: Date.now() + mins * 60000, c };
    await env.HEAT.put("sched", JSON.stringify(s));
    if (s.on) { const r = await heatTickLogged(env, true); if (r.error) throw new Error(r.error); } else await tuyaSend(env, [{ code: "temp_set", value: c }]);
  } else if (b.action === "cancelBoost") {
    s.boost = null; await env.HEAT.put("sched", JSON.stringify(s));
    if (s.on) await heatTickLogged(env, true);
  } else return [{ error: "Unknown action" }, 400];
  return [await heatingState(env), 200];
}

export default {
  async fetch(req, env) {
    if (req.method === "OPTIONS") return new Response(null, { headers: cors(env) });
    const u = new URL(req.url);
    try {
      if (u.pathname === "/addresses") {
        const pc = (u.searchParams.get("postcode") || "").trim().toUpperCase();
        if (!PC.test(pc)) return reply({ error: "Enter a valid UK postcode" }, 400, env);
        return reply({ postcode: pc, addresses: await addresses(pc) }, 200, env, 3600);
      }
      if (u.pathname === "/schedule") {
        const uprn = (u.searchParams.get("uprn") || "").trim();
        if (!/^\d{5,13}$/.test(uprn)) return reply({ error: "Invalid property reference" }, 400, env);
        return reply({ uprn, fetched: new Date().toISOString(), items: await schedule(uprn) }, 200, env, 3600);
      }
      if (u.pathname === "/alerts") {
        const rg = (u.searchParams.get("region") || "NE").toUpperCase();
        if (!MO_REGIONS.has(rg)) return reply({ error: "Unknown region" }, 400, env);
        return reply(await alerts(rg, u.searchParams.get("raw")), 200, env, 600);
      }
      if (u.pathname === "/thermo" && u.searchParams.get("diag")) return reply(await diagnose(env), 200, env);
      if (u.pathname === "/thermo" && u.searchParams.get("all")) {
        const tok = (await tuya(env, "/v1.0/token?grant_type=1")).access_token;
        return reply(await tuya(env, "/v2.0/cloud/thing/" + env.TUYA_DEVICE + "/shadow/properties", tok), 200, env);
      }
      if (u.pathname === "/heating" && req.method === "POST") { const [o, c] = await heatingAction(env, req); return reply(o, c, env); }
      if (u.pathname === "/heating") return reply(await heatingState(env), 200, env);
      if (u.pathname === "/thermo") return reply(await thermostat(env), 200, env, 30);
      return reply({ ok: true, routes: ["/addresses?postcode=", "/schedule?uprn=", "/thermo", "/alerts", "/heating"] }, 200, env);
    } catch (e) { return reply({ error: String(e.message || e) }, 502, env); }
  },
  async scheduled(event, env, ctx) { ctx.waitUntil(heatTickLogged(env)); }
};
