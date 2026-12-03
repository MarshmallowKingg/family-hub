// Supabase Edge Function: your Octopus Energy tariff prices + upcoming free-electricity sessions.
// Secrets: OCTOPUS_API_KEY  (octopus.energy > Account > Personal details > Developer settings / API access)
//          OCTOPUS_ACCOUNT  (account number, e.g. A-1234ABCD)
// Prices come from Octopus's official API. Free sessions come from the community feed used by the
// popular Home Assistant Octopus integration (Octopus doesn't publish them in its own API).
// Body: {} = read prices + sessions; { action: "setAuto", on, power } = auto-schedule charging for free sessions.

import { createClient } from "jsr:@supabase/supabase-js@2";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};
const API = "https://api.octopus.energy/v1";
const FREE_FEED = "https://oe-api.davidskendall.co.uk/free_electricity.json";
const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
const env = (k: string) => (Deno.env.get(k) || "").trim();
let cache: { at: number; data: Record<string, unknown> } | null = null;

async function isFamily(req: Request) {
  const jwt = (req.headers.get("authorization") || "").replace(/^bearer\s+/i, "");
  if (!jwt) return false;
  const { data } = await admin.auth.getUser(jwt);
  return !!data?.user;
}

async function get(url: string, auth = false) {
  const r = await fetch(url, {
    headers: auth ? { Authorization: "Basic " + btoa(env("OCTOPUS_API_KEY") + ":") } : {},
    signal: AbortSignal.timeout(12000),
  });
  if (r.status === 401) throw new Error("Octopus rejected the API key");
  if (r.status === 404) throw new Error("Octopus account not found – check OCTOPUS_ACCOUNT");
  if (!r.ok) throw new Error(`Octopus API ${r.status}`);
  return r.json();
}

// Find the tariff that's active now for import and export
function activeTariffs(acct: any) {
  const now = Date.now(), out: Record<string, any> = { _points: [] };
  for (const prop of acct.properties || []) {
    if (prop.moved_out_at && new Date(prop.moved_out_at).getTime() < now) continue;
    for (const mp of prop.electricity_meter_points || []) {
      out._points.push({ export: !!mp.is_export, tariffs: (mp.agreements || []).length });
      for (const ag of mp.agreements || []) {
        const from = new Date(ag.valid_from).getTime(), to = ag.valid_to ? new Date(ag.valid_to).getTime() : Infinity;
        if (from <= now && now < to) out[mp.is_export ? "export" : "import"] = ag.tariff_code;
      }
    }
  }
  return out;
}
// E-1R-AGILE-24-10-01-M -> AGILE-24-10-01 (best guess; the account's own product code is used when available)
const productOf = (tariff: string) => tariff.split("-").slice(2, -1).join("-");

// ---- Octopus account GraphQL (Kraken)
const KRAKEN = "https://api.oegb-kraken.energy/v1/graphql/";
let kraken: { token: string; at: number } | null = null;
async function gql(query: string, auth = true): Promise<any> {
  if (auth && (!kraken || Date.now() - kraken.at > 50 * 60_000)) {
    const t = await gql(`mutation { obtainKrakenToken(input: { APIKey: ${JSON.stringify(env("OCTOPUS_API_KEY"))} }) { token } }`, false);
    const token = t?.data?.obtainKrakenToken?.token;
    if (!token) throw new Error("Octopus account login failed");
    kraken = { token, at: Date.now() };
  }
  const r = await fetch(KRAKEN, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(auth && kraken ? { Authorization: `JWT ${kraken.token}` } : {}) },
    body: JSON.stringify({ query }), signal: AbortSignal.timeout(12000),
  });
  return r.json();
}

// Product code straight from the account (needed for business / non-public tariffs, e.g. IOG-SMB-FIX)
async function productFromAccount(tariff: string): Promise<string | null> {
  try {
    const a = await gql(`query { account(accountNumber: "${env("OCTOPUS_ACCOUNT")}") { electricityAgreements(active: true) { tariff { ... on TariffType { productCode tariffCode } } } } }`);
    const ag = (a?.data?.account?.electricityAgreements || []).find((x: any) => x?.tariff?.tariffCode === tariff);
    return ag?.tariff?.productCode || null;
  } catch (_) { return null; }
}

// Find the tariff's own price links in the product (all regions / payment types), always using the API key
async function tariffLinks(tariff: string) {
  let product = productOf(tariff), info: any = null;
  try { info = await get(`${API}/products/${product}/`, true); } catch (_) { /* try the account's product code */ }
  const findIn = (inf: any) => {
    for (const grp of ["single_register_electricity_tariffs", "dual_register_electricity_tariffs", "four_rate_ev_electricity_tariffs"]) {
      for (const region of Object.values(inf?.[grp] || {}) as any[]) {
        for (const pay of Object.values(region || {}) as any[]) {
          if (pay?.code?.toUpperCase() === tariff.toUpperCase()) return pay.links || [];
        }
      }
    }
    return null;
  };
  let links = info ? findIn(info) : null;
  if (!links) {
    const p2 = await productFromAccount(tariff);
    if (p2) { product = p2; try { links = findIn(await get(`${API}/products/${p2}/`, true)); } catch (_) { /* fall through */ } }
  }
  const base = `${API}/products/${product}/electricity-tariffs/${tariff}`;
  const href = (rel: string, path: string) => (links || []).find((l: any) => l.rel === rel)?.href || `${base}/${path}/`;
  return { product, std: href("standard_unit_rates", "standard-unit-rates"), day: href("day_unit_rates", "day-unit-rates"),
    night: href("night_unit_rates", "night-unit-rates"), standing: href("standing_charges", "standing-charges") };
}

async function rates(tariff: string, fromISO: string, toISO: string) {
  const L = await tariffLinks(tariff);
  const q = (u: string) => `${u}${u.includes("?") ? "&" : "?"}period_from=${fromISO}&period_to=${toISO}&page_size=1500`;
  let unit: any[] = [];
  if (tariff.toUpperCase().startsWith("E-2R-")) {
    const [d, n] = await Promise.all([get(q(L.day), true), get(q(L.night), true)]);
    unit = [...(d.results || []), ...(n.results || [])];
  } else {
    unit = (await get(q(L.std), true)).results || [];
  }
  const sc = (await get(`${L.standing}${L.standing.includes("?") ? "&" : "?"}period_from=${fromISO}&page_size=5`, true)).results || [];
  return {
    product: L.product,
    rates: unit.map((r: any) => ({ from: r.valid_from, to: r.valid_to, p: Math.round(r.value_inc_vat * 100) / 100 }))
      .sort((a: any, b: any) => (a.from < b.from ? -1 : 1)),
    standingP: sc[0] ? Math.round(sc[0].value_inc_vat * 100) / 100 : null,
  };
}

// ---- Intelligent Octopus Go: the car's planned smart-charge slots (cached 2 min, they change often)
let dcache: { at: number; data: unknown } | null = null;
async function carDispatches() {
  if (dcache && Date.now() - dcache.at < 2 * 60_000) return dcache.data;
  try {
    const acct = JSON.stringify(env("OCTOPUS_ACCOUNT"));
    const d = await gql(`query { devices(accountNumber: ${acct}) { id deviceType __typename ... on SmartFlexVehicle { make model } ... on SmartFlexChargePoint { make model } } }`);
    const dev = (d?.data?.devices || []).find((x: any) => /VEHICLE|CHARGE/i.test(String(x.deviceType || x.__typename)));
    if (d?.errors?.length) throw new Error(d.errors.map((e: any) => e.message).join("; "));
    if (!dev) {
      const seen = (d?.data?.devices || []).map((x: any) => x.deviceType || x.__typename).join(", ") || "none";
      dcache = { at: Date.now(), data: { device: null, note: `No car/charger linked to Intelligent Go on this account (devices: ${seen})`, planned: [], completed: [] } };
      return dcache.data;
    }
    const q = await gql(`query {
      devices(accountNumber: ${acct}, deviceId: ${JSON.stringify(dev.id)}) { id status { currentState ... on SmartFlexVehicleStatus { stateOfCharge { value } } ... on SmartFlexChargePointStatus { stateOfCharge { value } } } }
      flexPlannedDispatches(deviceId: ${JSON.stringify(dev.id)}) { start end type energyAddedKwh }
      completedDispatches(accountNumber: ${acct}) { start end delta }
    }`);
    if (q?.errors?.length && !q?.data) throw new Error(q.errors.map((e: any) => e.message).join("; "));
    const st = q?.data?.devices?.[0]?.status || {};
    const since = Date.now() - 24 * 3600_000;
    const data = {
      device: { make: dev.make || null, model: dev.model || null, state: st.currentState || null, soc: st.stateOfCharge?.value ?? null },
      planned: (q?.data?.flexPlannedDispatches || []).map((x: any) => ({ start: new Date(x.start).toISOString(), end: new Date(x.end).toISOString(), kwh: x.energyAddedKwh != null ? Math.abs(Number(x.energyAddedKwh)) : null, type: x.type || null }))
        .filter((x: any) => new Date(x.end).getTime() > Date.now()).sort((a: any, b: any) => (a.start < b.start ? -1 : 1)),
      completed: (q?.data?.completedDispatches || []).map((x: any) => ({ start: new Date(x.start).toISOString(), end: new Date(x.end).toISOString(), kwh: x.delta != null ? Math.abs(Number(x.delta)) : null }))
        .filter((x: any) => new Date(x.end).getTime() > since).sort((a: any, b: any) => (a.start < b.start ? -1 : 1)),
    };
    dcache = { at: Date.now(), data };
    return data;
  } catch (e) { return { error: String((e as Error).message || e), planned: [], completed: [] }; }
}

// ---- Fallback: read prices straight from the account (business / non-public tariffs aren't in the price list)
async function ratesFromAccount(tariff: string, fromISO: string, toISO: string) {
  const a = await gql(`query { account(accountNumber: ${JSON.stringify(env("OCTOPUS_ACCOUNT"))}) { electricityAgreements(active: true) {
    tariff { __typename
      ... on StandardTariff { tariffCode unitRate standingCharge }
      ... on DayNightTariff { tariffCode dayRate nightRate standingCharge }
      ... on ThreeRateTariff { tariffCode dayRate nightRate offPeakRate standingCharge }
      ... on HalfHourlyTariff { tariffCode standingCharge unitRates { validFrom validTo value } }
    } } } }`);
  if (a?.errors?.length) throw new Error("account prices: " + a.errors.map((e: any) => e.message).join("; "));
  const t = (a?.data?.account?.electricityAgreements || []).map((x: any) => x.tariff).find((x: any) => x?.tariffCode?.toUpperCase() === tariff.toUpperCase());
  if (!t) throw new Error("account prices: tariff not found on the account");
  const r2 = (v: any) => Math.round(Number(v) * 100) / 100;
  const from = new Date(fromISO), to = new Date(toISO);
  let rates: any[] = [];
  if (t.__typename === "HalfHourlyTariff") {
    rates = (t.unitRates || []).map((u: any) => ({ from: u.validFrom, to: u.validTo, p: r2(u.value) }))
      .filter((u: any) => (!u.to || new Date(u.to) > from) && new Date(u.from) < to);
  } else if (t.__typename === "StandardTariff") {
    rates = [{ from: fromISO, to: null, p: r2(t.unitRate) }];
  } else {
    // Two/three-rate: build daily cheap window. Intelligent Go = 23:30–05:30 UK time; otherwise assume 00:30–07:30.
    const iog = /IOG|INTELLI|GO/i.test(tariff), [cs, ce] = iog ? ["23:30", "05:30"] : ["00:30", "07:30"];
    const cheap = r2(t.offPeakRate ?? t.nightRate), dear = r2(t.dayRate);
    const ukMidnight = (d: Date) => { const s = d.toLocaleString("sv-SE", { timeZone: "Europe/London" }).slice(0, 10); return s; };
    const at = (day: string, hm: string) => { // UK local time -> UTC Date
      const guess = new Date(`${day}T${hm}:00Z`); const off = new Date(guess.toLocaleString("en-US", { timeZone: "Europe/London" })).getTime() - new Date(guess.toLocaleString("en-US", { timeZone: "UTC" })).getTime();
      return new Date(guess.getTime() - off);
    };
    for (let d = new Date(from.getTime() - 864e5); d < to; d = new Date(d.getTime() + 864e5)) {
      const day = ukMidnight(d), next = ukMidnight(new Date(d.getTime() + 864e5));
      const a1 = at(day, ce), b1 = at(day, cs), c1 = at(next, ce);
      rates.push({ from: at(day, "00:00").toISOString(), to: a1.toISOString(), p: cs > ce ? cheap : dear });
      rates.push({ from: a1.toISOString(), to: b1.toISOString(), p: cs > ce ? dear : cheap });
      rates.push({ from: b1.toISOString(), to: at(next, "00:00").toISOString(), p: cs > ce ? cheap : dear });
      void c1;
    }
    rates = rates.filter((u) => new Date(u.to) > from && new Date(u.from) < to);
  }
  return { rates: rates.sort((x, y) => (x.from < y.from ? -1 : 1)), standingP: t.standingCharge != null ? r2(t.standingCharge) : null, type: t.__typename };
}

async function freeSessions() {
  try {
    const r = await fetch(FREE_FEED, { signal: AbortSignal.timeout(8000) });
    const j = await r.json();
    return (j.data || []).filter((s: any) => !s.is_test && new Date(s.end).getTime() > Date.now())
      .map((s: any) => ({ id: String(s.id ?? s.code ?? s.start), start: new Date(s.start).toISOString(), end: new Date(s.end).toISOString() }));
  } catch (_) { return null; } // feed down: show prices anyway
}

async function getAuto() {
  const { data } = await admin.from("kv").select("key, value").in("key", ["auto_free", "auto_free_power", "follow_car", "follow_car_power"]);
  const m = Object.fromEntries((data || []).map((r: any) => [r.key, r.value]));
  return { on: m.auto_free === "on", power: Number(m.auto_free_power || 3000),
    followCar: m.follow_car === "on", followPower: Number(m.follow_car_power || 1000) };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  const json = (d: unknown, status = 200) => new Response(JSON.stringify(d), { status, headers: { ...CORS, "Content-Type": "application/json" } });
  if (!(await isFamily(req))) return json({ error: "Not signed in" }, 401);
  try {
    const body = await req.json().catch(() => ({}));
    if (body.action === "setFollow") {
      await admin.from("kv").upsert([
        { key: "follow_car", value: body.on ? "on" : "off" },
        { key: "follow_car_power", value: String(Math.min(3500, Math.max(300, Number(body.power) || 1000))) },
        { key: "follow_car_checked", value: "0" }, // check straight away
      ]);
      return json({ ok: true, auto: await getAuto() });
    }
    if (body.action === "setAuto") {
      await admin.from("kv").upsert([
        { key: "auto_free", value: body.on ? "on" : "off" },
        { key: "auto_free_power", value: String(Math.min(3500, Math.max(500, Number(body.power) || 3000))) },
      ]);
      return json({ ok: true, auto: await getAuto() });
    }
    if (!env("OCTOPUS_API_KEY") || !env("OCTOPUS_ACCOUNT")) throw new Error("OCTOPUS_API_KEY / OCTOPUS_ACCOUNT secrets not set");
    if (cache && Date.now() - cache.at < 10 * 60_000) return json({ ...cache.data, car: await carDispatches(), auto: await getAuto() });

    const acct = await get(`${API}/accounts/${encodeURIComponent(env("OCTOPUS_ACCOUNT"))}/`, true);
    const t = activeTariffs(acct);
    if (!t.import) throw new Error("No active electricity tariff found on the account");
    const from = new Date(Date.now() - 3600_000).toISOString(), to = new Date(Date.now() + 48 * 3600_000).toISOString();
    const [imp, exp, sessions] = await Promise.all([
      rates(t.import, from, to),
      t.export ? rates(t.export, from, to).catch((e) => ({ error: String(e.message || e) })) : Promise.resolve(null),
      freeSessions(),
    ]);
    let priceSource = "price list";
    if (!imp.rates.length) { // business / non-public tariff: use the account's own prices
      try { const acc = await ratesFromAccount(t.import, from, to); imp.rates = acc.rates; imp.standingP = acc.standingP ?? imp.standingP; priceSource = "account (" + acc.type + ")"; }
      catch (e) { priceSource = "none – " + String((e as Error).message || e); }
    }
    if (exp && !(exp as any).error && !(exp as any).rates.length) {
      try { (exp as any).rates = (await ratesFromAccount(t.export, from, to)).rates; } catch (e) { (exp as any).error = String((e as Error).message || e); }
    }
    const data = { importTariff: t.import, importProduct: imp.product, importRates: imp.rates, standingP: imp.standingP, priceSource,
      exportTariff: t.export || null, exportRates: exp && !(exp as any).error ? (exp as any).rates : [],
      exportError: exp && (exp as any).error ? (exp as any).error : null, meterPoints: t._points, freeSessions: sessions, fetched: new Date().toISOString() };
    cache = { at: Date.now(), data };
    return json({ ...data, car: await carDispatches(), auto: await getAuto() });
  } catch (e) {
    console.error("octopus failed:", String(e));
    return json({ error: String((e as Error).message || e) }, 500);
  }
});
