// Supabase Edge Function: runs the hub's "force charge from grid" windows (e.g. Octopus free-electricity sessions).
// Called every minute by pg_cron (header x-cron-secret) and straight after the hub adds/cancels a window
// (signed-in user's token). Turn OFF "Enforce JWT verification" for this function; it checks callers itself.
//
// Secrets: SOLAX_CLIENT_ID, SOLAX_CLIENT_SECRET  (developer.solaxcloud.com > Application)
//          SOLAX_INVERTER_SN                       (inverter serial, Developer Portal > Device list)
//          CRON_SECRET                             (any long random string, also used in the cron job)
// Uses the official SolaX Developer OpenAPI (EU region). After each window the inverter exits remote
// control and returns to whatever mode/TOU settings it had before.

import { createClient } from "jsr:@supabase/supabase-js@2";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-cron-secret",
};
const BASE = "https://openapi-eu.solaxcloud.com";
const EXIT_REMOTE_CONTROL = 160; // after the window, return to the inverter's own settings
const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
const env = (k: string) => (Deno.env.get(k) || "").trim();

// ---- SolaX auth: token lasts ~30 days; keep it in the private kv table so cold starts don't re-auth
async function token(force = false): Promise<string> {
  if (!force) {
    const { data } = await sb.from("kv").select("value, expires_at").eq("key", "solax_token").maybeSingle();
    if (data && new Date(data.expires_at).getTime() > Date.now() + 3600_000) return data.value;
  }
  const r = await fetch(`${BASE}/openapi/auth/get_token`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ client_id: env("SOLAX_CLIENT_ID"), client_secret: env("SOLAX_CLIENT_SECRET"), grant_type: "CICS" }),
    signal: AbortSignal.timeout(15000),
  });
  const j = await r.json();
  if (j.code !== 0 || !j.result?.access_token) throw new Error(`SolaX login failed (${j.code}): ${j.message || "check client ID/secret"}`);
  const expires = new Date(Date.now() + (j.result.expires_in || 2591999) * 1000).toISOString();
  await sb.from("kv").upsert({ key: "solax_token", value: j.result.access_token, expires_at: expires });
  return j.result.access_token;
}

async function solax(path: string, body: Record<string, unknown>, retry = true): Promise<unknown> {
  const t = await token();
  const r = await fetch(BASE + path, {
    method: "POST",
    headers: { Authorization: `bearer ${t}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15000),
  });
  const j = await r.json();
  if ([10400, 10401, 10402].includes(j.code) && retry) { await token(true); return solax(path, body, false); }
  // Control commands answer 10000 = "Operation successful" (other calls use 0)
  if (j.code !== 0 && j.code !== 10000) throw new Error(`SolaX ${path.split("/").pop()} failed (${j.code}): ${j.message || ""}`);
  const st = j.result?.[env("SOLAX_INVERTER_SN")]?.status;
  if (st === 1) throw new Error("Inverter is offline");
  if (st === 2) throw new Error("Inverter rejected the command");
  return j;
}

const sn = () => env("SOLAX_INVERTER_SN");
// Negative batteryPower = charge. PV keeps running; the shortfall comes from the grid.
const forceCharge = (watts: number, seconds: number) =>
  solax("/openapi/v2/device/inverter_vpp_mode/push_power/positive_or_negative_mode", {
    snList: [sn()], batteryPower: -Math.abs(watts), timeOfDuration: Math.max(60, Math.round(seconds)),
    nextMotion: EXIT_REMOTE_CONTROL, businessType: 1,
  });
const stopCharge = () => solax("/openapi/v2/device/inverter_vpp_mode/exit_vpp_mode", { snList: [sn()], businessType: 1 });

// ---- Octopus free-electricity sessions -> charge windows (when "auto" is switched on in the hub)
const FREE_FEED = "https://oe-api.davidskendall.co.uk/free_electricity.json";
async function autoSchedule(log: string[]) {
  const { data } = await sb.from("kv").select("key, value").in("key", ["auto_free", "auto_free_power", "auto_free_checked"]);
  const m = Object.fromEntries((data || []).map((r: any) => [r.key, r.value]));
  if (m.auto_free !== "on") return;
  if (m.auto_free_checked && Date.now() - Number(m.auto_free_checked) < 15 * 60_000) return; // check every 15 min
  await sb.from("kv").upsert({ key: "auto_free_checked", value: String(Date.now()) });
  try {
    const j = await (await fetch(FREE_FEED, { signal: AbortSignal.timeout(8000) })).json();
    for (const s of j.data || []) {
      if (s.is_test || new Date(s.end).getTime() <= Date.now()) continue;
      const { error } = await sb.from("charge_windows").upsert({
        start_at: new Date(s.start).toISOString(), end_at: new Date(s.end).toISOString(),
        power_w: Number(m.auto_free_power || 3000), source_id: "octopus-free-" + (s.id ?? s.code ?? s.start),
        note: "Octopus free session (auto)",
      }, { onConflict: "source_id", ignoreDuplicates: true });
      if (!error) log.push(`auto ${s.start}`);
    }
  } catch (e) { log.push("free feed unavailable: " + e); }
}

// ---- "Charge battery with car": mirror Intelligent Octopus Go's car smart-charge slots as battery charge windows
const KRAKEN = "https://api.oegb-kraken.energy/v1/graphql/";
let kraken: { token: string; at: number } | null = null;
async function gql(query: string, auth = true): Promise<any> {
  if (auth && (!kraken || Date.now() - kraken.at > 50 * 60_000)) {
    const t = await gql(`mutation { obtainKrakenToken(input: { APIKey: ${JSON.stringify(env("OCTOPUS_API_KEY"))} }) { token } }`, false);
    if (!t?.data?.obtainKrakenToken?.token) throw new Error("Octopus login failed");
    kraken = { token: t.data.obtainKrakenToken.token, at: Date.now() };
  }
  const r = await fetch(KRAKEN, { method: "POST", signal: AbortSignal.timeout(12000),
    headers: { "Content-Type": "application/json", ...(auth && kraken ? { Authorization: `JWT ${kraken.token}` } : {}) },
    body: JSON.stringify({ query }) });
  return r.json();
}
async function carSlots(): Promise<{ start: string; end: string }[]> {
  const acct = JSON.stringify(env("OCTOPUS_ACCOUNT"));
  const d = await gql(`query { devices(accountNumber: ${acct}) { id deviceType __typename } }`);
  const dev = (d?.data?.devices || []).find((x: any) => /VEHICLE|CHARGE/i.test(String(x.deviceType || x.__typename)));
  if (!dev) return [];
  const q = await gql(`query { flexPlannedDispatches(deviceId: ${JSON.stringify(dev.id)}) { start end } }`);
  if (q?.errors?.length && !q?.data) throw new Error(q.errors.map((e: any) => e.message).join("; "));
  return (q?.data?.flexPlannedDispatches || []).map((x: any) => ({ start: new Date(x.start).toISOString(), end: new Date(x.end).toISOString() }))
    .filter((x: any) => new Date(x.end).getTime() > Date.now());
}
async function followCar(log: string[]) {
  const { data } = await sb.from("kv").select("key, value").in("key", ["follow_car", "follow_car_power", "follow_car_checked"]);
  const m = Object.fromEntries((data || []).map((r: any) => [r.key, r.value]));
  const { data: mine } = await sb.from("charge_windows").select("*").like("source_id", "car-%").in("status", ["scheduled", "active"]);
  if (m.follow_car !== "on") { // switched off: stop anything this feature started
    for (const w of mine || []) await sb.from("charge_windows").update({ status: w.status === "active" ? "cancel" : "cancelled", note: "Car-follow switched off" }).eq("id", w.id);
    return;
  }
  if (m.follow_car_checked && Date.now() - Number(m.follow_car_checked) < 2 * 60_000) return; // check Octopus every 2 min
  await sb.from("kv").upsert({ key: "follow_car_checked", value: String(Date.now()) });
  if (!env("OCTOPUS_API_KEY") || !env("OCTOPUS_ACCOUNT")) { log.push("follow car: Octopus secrets missing"); return; }
  const power = Number(m.follow_car_power || 1000);
  let slots: { start: string; end: string }[];
  try { slots = await carSlots(); } catch (e) { log.push("follow car: " + e); return; }
  const id = (s: { start: string }) => "car-" + s.start;
  // existing car windows: drop ones Octopus cancelled, stretch/shrink ones it changed
  for (const w of mine || []) {
    if (new Date(w.end_at).getTime() <= Date.now() + 60_000) continue; // finishing normally: tick marks it done
    const s = slots.find((x) => id(x) === w.source_id);
    if (!s) {
      await sb.from("charge_windows").update({ status: w.status === "active" ? "cancel" : "cancelled", note: "Octopus dropped this car slot" }).eq("id", w.id);
      log.push(`car slot gone ${w.source_id}`);
    } else if (new Date(s.end).getTime() !== new Date(w.end_at).getTime()) {
      // re-send with the new length if it's already running
      await sb.from("charge_windows").update({ end_at: s.end, status: "scheduled", tries: 0 }).eq("id", w.id);
      log.push(`car slot changed ${w.source_id}`);
    }
  }
  // new slots: add a battery window unless one of your own windows already covers that time
  const { data: others } = await sb.from("charge_windows").select("start_at, end_at, source_id").in("status", ["scheduled", "active"]);
  for (const s of slots) {
    if ((mine || []).some((w: any) => w.source_id === id(s))) continue;
    const clash = (others || []).some((w: any) => !String(w.source_id || "").startsWith("car-") && new Date(w.start_at) < new Date(s.end) && new Date(w.end_at) > new Date(s.start));
    if (clash) continue;
    const { error } = await sb.from("charge_windows").upsert({ start_at: s.start, end_at: s.end, power_w: power, source_id: id(s), note: "With car smart charge" },
      { onConflict: "source_id", ignoreDuplicates: true });
    if (!error) log.push(`car slot added ${s.start}`);
  }
}

async function tick() {
  const now = Date.now(), log: string[] = [];
  await followCar(log);
  await autoSchedule(log);
  const { data: rows, error } = await sb.from("charge_windows").select("*")
    .in("status", ["scheduled", "active", "cancel"]).order("start_at");
  if (error) throw error;
  for (const w of rows || []) {
    const start = new Date(w.start_at).getTime(), end = new Date(w.end_at).getTime();
    try {
      if (w.status === "cancel") {
        await stopCharge();
        await sb.from("charge_windows").update({ status: "cancelled", note: "Stopped early" }).eq("id", w.id);
        log.push(`stopped ${w.id}`);
      } else if (w.status === "active" && end <= now) {
        await sb.from("charge_windows").update({ status: "done" }).eq("id", w.id); // inverter already exited by itself
      } else if (w.status === "scheduled" && end <= now) {
        await sb.from("charge_windows").update({ status: "error", note: "Window passed before it could start" }).eq("id", w.id);
      } else if (w.status === "scheduled" && start <= now + 30_000) {
        await forceCharge(w.power_w, (end - now) / 1000);
        await sb.from("charge_windows").update({ status: "active", note: null }).eq("id", w.id);
        log.push(`started ${w.id}`);
      }
    } catch (e) {
      const tries = (w.tries || 0) + 1;
      await sb.from("charge_windows").update({ tries, note: String(e.message || e), status: tries >= 3 ? "error" : w.status }).eq("id", w.id);
      log.push(`error ${w.id}: ${e}`);
    }
  }
  return log;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  const json = (d: unknown, status = 200) => new Response(JSON.stringify(d), { status, headers: { ...CORS, "Content-Type": "application/json" } });
  // Allowed callers: the cron job (shared secret) or a signed-in hub user
  const cronOk = env("CRON_SECRET") && req.headers.get("x-cron-secret") === env("CRON_SECRET");
  let userOk = false;
  const jwt = (req.headers.get("authorization") || "").replace(/^bearer\s+/i, "");
  if (!cronOk && jwt) { const { data } = await sb.auth.getUser(jwt); userOk = !!data?.user; }
  if (!cronOk && !userOk) return json({ error: "Not allowed" }, 401);
  try {
    if (!env("SOLAX_CLIENT_ID") || !env("SOLAX_CLIENT_SECRET") || !sn()) throw new Error("SOLAX_CLIENT_ID / SOLAX_CLIENT_SECRET / SOLAX_INVERTER_SN secrets not set");
    const body = await req.json().catch(() => ({}));
    if (body.action === "exit") {
      await stopCharge();
      await sb.from("charge_windows").update({ status: "cancelled", note: "Returned to normal" }).in("status", ["scheduled", "active", "cancel"]).lte("start_at", new Date().toISOString());
      return json({ ok: true, exited: true });
    }
    return json({ ok: true, log: await tick() });
  } catch (e) {
    console.error("charge-tick failed:", String(e));
    return json({ error: String(e.message || e) }, 500);
  }
});
