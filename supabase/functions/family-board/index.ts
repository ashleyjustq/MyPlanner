import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2";

/* family-board — backend for the kids' wall display (family-board.html).
   The wall screen can't do a Google sign-in, so instead of a user JWT it sends
   a long random device key (x-board-key). We store only its SHA-256 hash in
   public.board_keys (RLS on, no policies = service role only). To revoke a
   screen, delete its row.

   What a board key can do (deliberately narrow):
   - read open + done-today tasks owned by David: kids' chores (Kid property, or a
     "Name:" title prefix as a fallback) and David's own tasks (no Kid)
   - mark one of David's tasks done / not done, and tick routine steps (kept in board_routine_checks)
   - read Ashley's recipes (read-only)
   - read the next 7 days of Family (Sage/Basil), Home (Tangerine) and Church
     (Lavender/Grape) colored events from Ashley's primary Google Calendar, never private ones
   - read kids' point totals/history (Kid - Points on completed tasks) and the reward list,
   - read birthdays from the planner, and images in the Drive folder "Family Board Photos"
   - read this week's planner shopping list, add or remove an item, and tick items off
     (unchecked items from last week carry into the new week the first time it's read)
   - read YouVersion's verse of the day (NLT), cached once a day in planner_data "board_votd"
   - read the family prayer wall and gratitude list; add a heart to a gratitude entry or a
     prayer to a request (counters only: each tap adds one), and add a new prayer request or
     gratitude entry tagged with the family member who picked their name on the screen
   A signed-in planner user (Ashley or David, Supabase JWT) can also use the faith actions:
   read, add, mark answered and remove prayers and gratitude entries; Ashley can also list
   David's kid-tagged tasks and create new ones (owner David, Home, Kid, Kid - Points). */

// Deployed copy has the real values inline (same as hubspot-tasks); kept out of this public repo.
const HUBSPOT_TOKEN = "__HUBSPOT_TOKEN__";
const DAVID_OWNER_ID = "46343310";
const ASHLEY_USER_ID = "badbee59-b4e3-4ee2-842b-14c7417a51d0";
const GOOGLE_CLIENT_ID = "__GOOGLE_CLIENT_ID__";
const GOOGLE_CLIENT_SECRET = "__GOOGLE_CLIENT_SECRET__";
const KIDS = ["Anthony", "Daniel", "Arabelle"];
const PEOPLE = [...KIDS, "David"];
const TZ = "America/Chicago";
// Same color scheme as the planner: Sage/Basil = family, Tangerine = home, Lavender/Grape = church.
const CAL_COLORS: Record<string, string> = { "2": "family", "10": "family", "6": "home", "1": "church", "3": "church" };
const SKIP_EVENT_TYPES = new Set(["focusTime", "outOfOffice", "workingLocation"]);
// "Weather for Oklahoma City" calendar (weather-in-calendar.com): one all-day event per day, titled "<icon> <temp>°".
const WEATHER_CAL_ID = "m44vgqplt2gheje652stiobrekk6ffne@import.calendar.google.com";
// That calendar only carries one temperature (the high), so lows come from Open-Meteo for the same city.
const WEATHER_LAT = 35.4676, WEATHER_LON = -97.5164;

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-board-key",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { ...cors, "Content-Type": "application/json" } });

const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, {
  auth: { persistSession: false },
});

async function sha256Hex(s: string) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
async function keyIsValid(key: string) {
  if (!key || key.length < 20) return false;
  const { data } = await admin.from("board_keys").select("key_hash").eq("key_hash", await sha256Hex(key)).maybeSingle();
  return !!data;
}

/* ---- Central-time day math (handles CST/CDT, unlike a fixed -05:00) ---- */
function centralToday(): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
}
function centralOffset(dateStr: string): string {
  const probe = new Date(dateStr + "T12:00:00Z");
  const name = new Intl.DateTimeFormat("en-US", { timeZone: TZ, timeZoneName: "shortOffset" })
    .formatToParts(probe).find((p) => p.type === "timeZoneName")?.value || "GMT-6";
  const m = name.match(/GMT([+-])(\d{1,2})(?::(\d{2}))?/);
  if (!m) return "-06:00";
  return `${m[1]}${m[2].padStart(2, "0")}:${m[3] || "00"}`;
}
const dayStartMs = (d: string) => new Date(`${d}T00:00:00${centralOffset(d)}`).getTime();
const dayEndMs = (d: string) => new Date(`${d}T23:59:59.999${centralOffset(d)}`).getTime();
function centralDate(raw?: string | null): string | null {
  if (!raw) return null;
  const d = new Date(/^\d+$/.test(raw) ? Number(raw) : raw);
  if (Number.isNaN(d.getTime())) return null;
  return new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit" }).format(d);
}
function addDays(d: string, n: number) {
  const x = new Date(d + "T12:00:00Z");
  x.setUTCDate(x.getUTCDate() + n);
  return x.toISOString().slice(0, 10);
}

/* ---- HubSpot ---- */
const TASK_PROPS = ["hs_task_subject", "hs_task_status", "hs_timestamp", "hs_task_completion_date", "hubspot_owner_id", "kid", "kid__points", "hs_task_body", "hs_repeat_status", "hs_task_repeat_interval", "hs_createdate"];
async function hsSearch(filters: unknown[], maxPages = 5) {
  const out: any[] = [];
  let after: string | undefined;
  for (let p = 0; p < maxPages; p++) {
    const body: any = { filterGroups: [{ filters }], properties: TASK_PROPS, limit: 100 };
    if (after) body.after = after;
    // HubSpot allows ~5 searches a second per account; wait and retry when we hit it.
    let r: Response;
    for (let attempt = 0; ; attempt++) {
      r = await fetch("https://api.hubapi.com/crm/v3/objects/tasks/search", {
        method: "POST",
        headers: { Authorization: `Bearer ${HUBSPOT_TOKEN}`, "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      if (r.status !== 429 || attempt >= 3) break;
      await r.text().catch(() => "");
      await new Promise((res) => setTimeout(res, 700 * (attempt + 1) + Math.random() * 400));
    }
    if (!r.ok) throw new Error(`HubSpot ${r.status}: ${(await r.text()).slice(0, 300)}`);
    const d = await r.json();
    out.push(...(d.results || []));
    after = d.paging?.next?.after;
    if (!after) break;
  }
  return out;
}
const PREFIX_RE = new RegExp(`^\\s*(${KIDS.join("|")})\\s*[:\\-–—]\\s*`, "i");
function kidOf(props: any): { kid: string; title: string } | null {
  const subject = String(props?.hs_task_subject || "").trim();
  const tagged = KIDS.find((k) => k.toLowerCase() === String(props?.kid || "").toLowerCase());
  const m = subject.match(PREFIX_RE);
  if (tagged) return { kid: tagged, title: m && m[1].toLowerCase() === tagged.toLowerCase() ? subject.replace(PREFIX_RE, "") : subject };
  if (m) {
    const kid = KIDS.find((k) => k.toLowerCase() === m[1].toLowerCase())!;
    return { kid, title: subject.replace(PREFIX_RE, "") || subject };
  }
  return null;
}

async function getChores() {
  const today = centralToday();
  const owner = { propertyName: "hubspot_owner_id", operator: "EQ", value: DAVID_OWNER_ID };
  const [open, done] = await Promise.all([
    hsSearch([owner, { propertyName: "hs_task_status", operator: "NEQ", value: "COMPLETED" },
      { propertyName: "hs_timestamp", operator: "LTE", value: String(dayEndMs(today)) }]),
    hsSearch([owner, { propertyName: "hs_task_status", operator: "EQ", value: "COMPLETED" },
      { propertyName: "hs_task_completion_date", operator: "BETWEEN", value: String(dayStartMs(today)), highValue: String(dayEndMs(today)) }], 2),
  ]);
  // Kids' columns = David-owned tasks with a Kid; David's column = his tasks without one.
  const kids: Record<string, { open: any[]; done: any[] }> = {};
  PEOPLE.forEach((k) => (kids[k] = { open: [], done: [] }));
  const jobs = await getJobs(today, done);
  const jobIds = new Set(jobs.map((j: any) => j.id));
  const add = (t: any, isDone: boolean) => {
    if (isPrize(t.properties)) return; // prize requests live on the Points tab, not the chore lists
    if (jobIds.has(t.id) || isOpenJob(t.properties)) return; // pick-up jobs have their own area
    const k = kidOf(t.properties) || { kid: "David", title: String(t.properties?.hs_task_subject || "Untitled task") };
    const dueIso = centralDate(t.properties?.hs_timestamp);
    kids[k.kid][isDone ? "done" : "open"].push({
      id: t.id, title: k.title, dueIso, overdue: !isDone && !!dueIso && dueIso < today, points: pointsOf(t.properties),
      steps: k.kid !== "David" ? stepsOf(t.properties?.hs_task_body) : null,
      _ts: new Date(t.properties?.hs_timestamp || 0).getTime() || 0,
    });
  };
  // Repeating kid chores are day-only: one still open from an earlier day is "missed". Mark it
  // Deferred in HubSpot (kept as a record) and leave it off the board. One-off kid chores
  // (e.g. "find your library book") stay open and show as past due until they're done.
  const missed = open.filter((t) => {
    const due = centralDate(t.properties?.hs_timestamp);
    return kidOf(t.properties) && isRepeating(t.properties) && !!due && due < today;
  });
  if (missed.length) await markMissed(missed.map((t) => t.id)).catch((e) => console.error("markMissed", e));
  const missedIds = new Set(missed.map((t) => t.id));
  open.filter((t) => !missedIds.has(t.id)).forEach((t) => add(t, false));
  done.forEach((t) => add(t, true));
  // Routines: a kid task whose notes list 2+ lines is a checklist; ticks are kept per day.
  const routineIds: string[] = [];
  for (const k of KIDS) for (const list of [kids[k].open, kids[k].done]) for (const t of list) if (t.steps) routineIds.push(t.id);
  if (routineIds.length) {
    const { data: checks } = await admin.from("board_routine_checks").select("task_id,steps").eq("day", today).in("task_id", routineIds);
    const ticked: Record<string, number[]> = {};
    (checks || []).forEach((c: any) => (ticked[c.task_id] = c.steps || []));
    for (const k of KIDS) {
      kids[k].open.forEach((t) => (t.steps = t.steps?.map((text: string, i: number) => ({ text, done: (ticked[t.id] || []).includes(i) })) || null));
      kids[k].done.forEach((t) => (t.steps = t.steps?.map((text: string) => ({ text, done: true })) || null));
    }
  }
  // Client-side sort (the Search API's sorts param 500s on tasks): overdue first, then by due time.
  for (const k of PEOPLE) {
    for (const list of [kids[k].open, kids[k].done]) {
      list.sort((a, b) => a._ts - b._ts);
      list.forEach((t) => delete t._ts);
    }
  }
  return { today, kids, jobs };
}

/* ---- Pick-up jobs: a David-owned task with Kid - Points but no Kid is a job anyone can take.
   A kid claims it (Kid is set to them, noted in board_job_claims), then checks it off for the
   points like any chore (setDone). Before it's done they can give it back (Kid cleared). ---- */
function isOpenJob(props: any) {
  const p = pointsOf(props);
  return !kidOf(props) && p !== null && p > 0;
}
async function getJobs(today: string, doneToday: any[]) {
  const [rows, { data: claims }] = await Promise.all([
    hsSearch([
      { propertyName: "hubspot_owner_id", operator: "EQ", value: DAVID_OWNER_ID },
      { propertyName: "kid__points", operator: "GT", value: "0" },
      { propertyName: "hs_task_status", operator: "IN", values: ["NOT_STARTED", "IN_PROGRESS", "WAITING"] },
    ], 2),
    admin.from("board_job_claims").select("task_id,kid"),
  ]);
  const claimed: Record<string, string> = {};
  (claims || []).forEach((c: any) => (claimed[c.task_id] = c.kid));
  const out: any[] = [];
  const row = (t: any, state: string, kid: string | null) => {
    const k = kidOf(t.properties);
    const dueIso = centralDate(t.properties?.hs_timestamp);
    out.push({ id: t.id, title: k ? k.title : String(t.properties?.hs_task_subject || "Job").replace(/^\s*job\s*[:\-–—]\s*/i, ""),
      points: pointsOf(t.properties), state, kid, dueIso, _ts: new Date(t.properties?.hs_timestamp || 0).getTime() || 0 });
  };
  for (const t of rows) {
    if (isOpenJob(t.properties)) row(t, "open", null);
    else if (claimed[t.id] && kidOf(t.properties)) row(t, "claimed", kidOf(t.properties)!.kid);
  }
  for (const t of doneToday) if (claimed[t.id] && kidOf(t.properties)) row(t, "done", kidOf(t.properties)!.kid);
  // Jobs posted for a later day stay hidden until that day.
  const shown = out.filter((j) => j.state !== "open" || !j.dueIso || j.dueIso <= today);
  shown.sort((a, b) => a._ts - b._ts);
  shown.forEach((j) => delete j._ts);
  return shown;
}
async function readTask(id: string) {
  if (!/^\d+$/.test(String(id || ""))) return null;
  const r = await fetch(`https://api.hubapi.com/crm/v3/objects/tasks/${id}?properties=${TASK_PROPS.join(",")}`, { headers: { Authorization: `Bearer ${HUBSPOT_TOKEN}` } });
  return r.ok ? await r.json() : null;
}
async function patchTask(id: string, properties: Record<string, string>) {
  const p = await fetch(`https://api.hubapi.com/crm/v3/objects/tasks/${id}`, {
    method: "PATCH", headers: { Authorization: `Bearer ${HUBSPOT_TOKEN}`, "Content-Type": "application/json" },
    body: JSON.stringify({ properties }),
  });
  if (!p.ok) throw new Error(`HubSpot ${p.status}: ${(await p.text()).slice(0, 200)}`);
}
async function claimJob(id: string, kidIn: string) {
  const kid = KIDS.find((k) => k.toLowerCase() === String(kidIn || "").toLowerCase());
  if (!kid) return json({ error: "Pick who is doing it" }, 400);
  const t = await readTask(id);
  if (!t || t.properties?.hubspot_owner_id !== DAVID_OWNER_ID) return json({ error: "Job not found" }, 404);
  if (t.properties?.hs_task_status === "COMPLETED") return json({ error: "That job is already done" }, 409);
  const cur = kidOf(t.properties);
  if (cur) return json({ error: cur.kid === kid ? "You already have this job" : `${cur.kid} already picked this one up` }, 409);
  if (!isOpenJob(t.properties)) return json({ error: "That isn't a pick-up job" }, 403);
  const { error } = await admin.from("board_job_claims").upsert({ task_id: id, kid, claimed_at: new Date().toISOString() });
  if (error) throw error;
  await patchTask(id, { kid });
  return json(await getChores());
}
async function giveBackJob(id: string) {
  const t = await readTask(id);
  const { data: c } = await admin.from("board_job_claims").select("kid").eq("task_id", String(id)).maybeSingle();
  if (!t || !c || t.properties?.hubspot_owner_id !== DAVID_OWNER_ID) return json({ error: "Job not found" }, 404);
  if (t.properties?.hs_task_status === "COMPLETED") return json({ error: "That job is already done" }, 409);
  await patchTask(id, { kid: "" });
  await admin.from("board_job_claims").delete().eq("task_id", String(id));
  return json(await getChores());
}

async function markMissed(ids: string[]) {
  for (let i = 0; i < ids.length; i += 100) {
    const r = await fetch("https://api.hubapi.com/crm/v3/objects/tasks/batch/update", {
      method: "POST",
      headers: { Authorization: `Bearer ${HUBSPOT_TOKEN}`, "Content-Type": "application/json" },
      body: JSON.stringify({ inputs: ids.slice(i, i + 100).map((id) => ({ id, properties: { hs_task_status: "DEFERRED" } })) }),
    });
    if (!r.ok) throw new Error(`HubSpot ${r.status}: ${(await r.text()).slice(0, 200)}`);
  }
}
// A kid task with negative points is a prize: open = waiting for a parent's OK, completed = approved.
function isPrize(props: any) {
  const p = pointsOf(props);
  return !!kidOf(props) && p !== null && p < 0;
}
// A repeating HubSpot task (repeat set, even if later stopped) -- vs a one-off.
function isRepeating(props: any) {
  return props?.hs_repeat_status === "REPEATING" || !!props?.hs_task_repeat_interval;
}
// A repeating kid chore can only be checked off on the day it's due; one-offs any time.
function dueBeforeToday(props: any) {
  const due = centralDate(props?.hs_timestamp);
  return !!kidOf(props) && isRepeating(props) && !!due && due < centralToday();
}

/* ---- Points: "Kid - Points" (kid__points) on completed kid tasks. A bonus is a completed
   task whose title is the reason; a redemption is one with negative points. ---- */
function pointsOf(props: any): number | null {
  const n = Number(props?.kid__points);
  return props?.kid__points === null || props?.kid__points === undefined || props?.kid__points === "" || !Number.isFinite(n) ? null : n;
}
async function getPoints() {
  const today = centralToday();
  const rows = await hsSearch([
    { propertyName: "hubspot_owner_id", operator: "EQ", value: DAVID_OWNER_ID },
    { propertyName: "hs_task_status", operator: "EQ", value: "COMPLETED" },
    { propertyName: "kid__points", operator: "HAS_PROPERTY" },
  ], 20);
  const kids: Record<string, { total: number; week: number; missedWeek: number; pending: number }> = {};
  KIDS.forEach((k) => (kids[k] = { total: 0, week: 0, missedWeek: 0, pending: 0 }));
  // Week = Monday through today, Central time.
  const dow = new Date(today + "T12:00:00Z").getUTCDay();
  const weekStart = addDays(today, -((dow + 6) % 7));
  const history: any[] = [];
  for (const t of rows) {
    const k = kidOf(t.properties);
    const pts = pointsOf(t.properties);
    if (!k || pts === null || pts === 0) continue;
    const dateIso = centralDate(t.properties?.hs_task_completion_date) || centralDate(t.properties?.hs_timestamp) || today;
    // Repeating chores only earn points when finished on the day they were due; one-offs earn
    // them whenever they're done (negatives always count).
    const dueIso = centralDate(t.properties?.hs_timestamp);
    if (pts > 0 && dueIso && dateIso > dueIso && isRepeating(t.properties)) continue;
    kids[k.kid].total += pts;
    if (dateIso >= weekStart && pts > 0) kids[k.kid].week += pts;
    history.push({ title: k.title, kid: k.kid, points: pts, dateIso, _ts: new Date(t.properties?.hs_task_completion_date || t.properties?.hs_timestamp || 0).getTime() || 0 });
  }
  // Missed = kid tasks marked Deferred (see markMissed), last 14 days.
  const missedRows = await hsSearch([
    { propertyName: "hubspot_owner_id", operator: "EQ", value: DAVID_OWNER_ID },
    { propertyName: "hs_task_status", operator: "EQ", value: "DEFERRED" },
    { propertyName: "hs_timestamp", operator: "GTE", value: String(dayStartMs(addDays(today, -14))) },
  ], 5).catch(() => []);
  for (const t of missedRows) {
    const k = kidOf(t.properties);
    const dueIso = centralDate(t.properties?.hs_timestamp);
    if (!k || !dueIso) continue;
    if (dueIso >= weekStart) kids[k.kid].missedWeek++;
    history.push({ title: k.title, kid: k.kid, points: 0, missed: true, dateIso: dueIso, _ts: dayEndMs(dueIso) });
  }
  history.sort((a, b) => b._ts - a._ts);
  history.forEach((h) => delete h._ts);
  // Prize requests still waiting for a parent: their points are held (not spendable twice).
  const pending: any[] = [];
  for (const t of await openPrizes()) {
    const k = kidOf(t.properties);
    if (!k) continue;
    const pts = -(pointsOf(t.properties) || 0);
    kids[k.kid].pending += pts;
    pending.push({ id: t.id, kid: k.kid, title: k.title.replace(/^Prize\s*[–-]\s*/, ""), points: pts, at: t.properties?.hs_createdate || null });
  }
  const rewards = (await readRewards())
    .map((r: any) => ({ name: String(r.name), points: Number(r.points), emoji: String(r.emoji || "🎁") }))
    .sort((a: any, b: any) => a.points - b.points);
  return { today, weekStart, kids, history: history.slice(0, 25), rewards, pending };
}
async function openPrizes() {
  return (await hsSearch([
    { propertyName: "hubspot_owner_id", operator: "EQ", value: DAVID_OWNER_ID },
    { propertyName: "kid__points", operator: "LT", value: "0" },
    { propertyName: "hs_task_status", operator: "IN", values: ["NOT_STARTED", "IN_PROGRESS", "WAITING"] },
  ], 2)).filter((t: any) => isPrize(t.properties));
}
async function readRewards() {
  const { data: rw } = await admin.from("planner_data").select("value").eq("user_id", ASHLEY_USER_ID).eq("key", "board_rewards").maybeSingle();
  return (Array.isArray(rw?.value) ? rw!.value : []).filter((r: any) => r && r.name && Number(r.points) > 0);
}
// A kid asks for a prize: creates an open David-owned kid task with negative points. A parent
// approves by checking it off (planner Kids card, David's planner or HubSpot); anyone can
// cancel it from the board (that deletes the request).
async function redeemPrize(kidIn: string, rewardName: string) {
  const kid = KIDS.find((k) => k.toLowerCase() === String(kidIn || "").toLowerCase());
  const reward = (await readRewards()).find((r: any) => String(r.name) === String(rewardName || ""));
  if (!kid || !reward) return json({ error: "Pick a kid and a prize" }, 400);
  const cost = Math.round(Number(reward.points));
  const pts = await getPoints();
  const k = pts.kids[kid];
  if (k.total - k.pending < cost) return json({ error: `${kid} needs ${cost - (k.total - k.pending)} more points`, points: pts }, 409);
  const today = centralToday();
  const properties: Record<string, string> = {
    hs_task_subject: `${kid}: Prize – ${reward.name} ${reward.emoji || "🎁"}`.trim(),
    hs_task_body: `<p>${kid} asked for this prize on the family board (${cost} points). Check it off to approve, or cancel it on the board's Points tab.</p>`,
    hs_task_status: "NOT_STARTED", hs_task_priority: "MEDIUM",
    hs_timestamp: String(new Date(`${today}T12:00:00${centralOffset(today)}`).getTime()),
    hubspot_owner_id: DAVID_OWNER_ID, projectclient: "Home", kid, kid__points: String(-cost), ...KID_TASK_PIPELINE,
  };
  const r = await fetch("https://api.hubapi.com/crm/v3/objects/tasks", {
    method: "POST", headers: { Authorization: `Bearer ${HUBSPOT_TOKEN}`, "Content-Type": "application/json" },
    body: JSON.stringify({ properties }),
  });
  if (!r.ok) return json({ error: `HubSpot ${r.status}: ${(await r.text()).slice(0, 300)}` }, 502);
  const d = await r.json();
  const after = await getPoints();
  // The search index lags a few seconds: make sure the new request shows right away.
  if (!after.pending.some((p: any) => p.id === d.id)) {
    after.kids[kid].pending += cost;
    after.pending.unshift({ id: d.id, kid, title: `${reward.name} ${reward.emoji || "🎁"}`.trim(), points: cost, at: new Date().toISOString() });
  }
  return json({ success: true, points: after });
}
async function cancelPrize(id: string) {
  if (!/^\d+$/.test(String(id || ""))) return json({ error: "Bad id" }, 400);
  const r = await fetch(`https://api.hubapi.com/crm/v3/objects/tasks/${id}?properties=${TASK_PROPS.join(",")}`, { headers: { Authorization: `Bearer ${HUBSPOT_TOKEN}` } });
  if (!r.ok) return json({ error: "Not found" }, 404);
  const t = await r.json();
  if (t.properties?.hubspot_owner_id !== DAVID_OWNER_ID || !isPrize(t.properties)) return json({ error: "Not a prize request" }, 403);
  if (t.properties?.hs_task_status === "COMPLETED") return json({ error: "That prize was already approved" }, 409);
  const d = await fetch(`https://api.hubapi.com/crm/v3/objects/tasks/${id}`, { method: "DELETE", headers: { Authorization: `Bearer ${HUBSPOT_TOKEN}` } });
  if (!d.ok && d.status !== 404) return json({ error: `HubSpot ${d.status}: ${(await d.text()).slice(0, 200)}` }, 502);
  const after = await getPoints();
  after.pending = after.pending.filter((p: any) => p.id !== id);
  return json({ success: true, points: after });
}

/* ---- Shopping list: the planner's list for this week (planner_data "meals-<Monday>", .shopping) ----
   Items are {text, done, cat}, same shape the planner uses, so both stay in sync.
   Department guess rules are copied from the planner (recGuessDept). */
const SHOP_FRUIT_RE = /\b(banana|apple|grape|clementine|strawberr|blueberr|raspberr|blackberr|kiwi|orange|lime|lemon|pear|peach|plum|mango|pineapple|melon|cherr|berries|fruit)/i;
const SHOP_DEPT_RULES: [string, RegExp][] = [
  ['Frozen', /\bfrozen\b/i],
  ['Fruit', /\b(lemon|lime|orange)s?\b.*\b(juice|zest|peel|rind)|\b(juice|zest|peel|rind)\b.*\b(lemon|lime|orange)|\blimejuice/i],
  ['Pantry', /\b(vinegar|oil|flour|sugar|salt|powder|dried|spice|seasoning|paprika|cumin|chili flake|pepper flake|black pepper|cinnamon|nutmeg|sauce|broth|stock|bouillon|rice|pasta|noodle|spaghetti|penne|bean|canned|can of|chickpea|lentil|honey|syrup|extract|vanilla|baking|cornstarch|yeast|soy|mayo|mayonnaise|mustard|ketchup|sriracha|salsa|nut|almond|pecan|walnut|peanut|cashew|oat|quinoa|breadcrumb|panko|cocoa|chocolate|tomato paste|diced tomato|crushed tomato|coconut milk|sesame|seed|nori|wasabi|mirin|pickled|caper|olive|puree|raisin|dressing|worcestershire|macaroni|pesto|oregano|coriander|mix|bisquick|cooking spray|cinammon|seaweed|crust)(?:e?s)?\b/i],
  ['Meat & Seafood', /\b(chicken|beef|pork|turkey|bacon|sausage|salmon|shrimp|prawn|fish|tuna|steak|ground meat|brisket|ham|lamb|crab|scallop|tilapia|cod|chorizo|prosciutto|pancetta|meatball|rib|tenderloin|sea bass|lobster|sashimi|filet|fillet|mignon|roast)(?:e?s)?\b/i],
  ['Dairy', /\b(milk|cream|butter|cheese|yogurt|egg|sour cream|parmesan|mozzarella|feta|ricotta|cheddar|half[- ]and[- ]half|cottage|ghee)(?:e?s)?\b/i],
  ['Bakery', /\b(bread|tortilla|bun|roll|pita|baguette|naan|croissant|bagel|english muffin|wrap)(?:e?s)?\b/i],
  ['Drinks', /\b(wine|vodka|tequila|rum|brandy|bourbon|whiskey|champagne|prosecco|beer|soda|sparkling|cider|amaretto|liqueur|triple sec|grand marnier|juice)(?:e?s)?\b/i],
  ['Vegetables', /tomato/i],
  ['Fruit', SHOP_FRUIT_RE],
  ['Vegetables', /\b(onion|garlic|pepper|jalape|lettuce|spinach|kale|carrot|celery|potato|broccoli|cilantro|parsley|basil|mint|ginger|mushroom|zucchini|cucumber|avocado|scallion|chive|green onion|shallot|cabbage|squash|corn|herb|asparagus|brussel|cauliflower|arugula|romaine|green bean|sweet potato|radish|leek|thyme|rosemary|dill|edamame|bok choy|sprout|pumpkin|sage|tomatillo)(?:e?s)?\b/i]
];
function shopGuessDept(text: string) { for (const [d, re] of SHOP_DEPT_RULES) if (re.test(text)) return d; return "Other"; }
function mondayOf(iso: string) {
  const d = new Date(iso + "T12:00:00Z");
  const dow = d.getUTCDay();
  d.setUTCDate(d.getUTCDate() + (dow === 0 ? -6 : 1 - dow));
  return d.toISOString().slice(0, 10);
}
function emptyWeek() {
  const meals: Record<string, unknown> = {};
  ["mon", "tue", "wed", "thu", "fri", "sat", "sun"].forEach((k) => { meals[k] = { breakfast: "", lunch: "", dinner: "", snacks: "" }; });
  return { meals, shopping: [] as any[] };
}
async function shopWeek() {
  const key = "meals-" + mondayOf(centralToday());
  const { data, error } = await admin.from("planner_data").select("value").eq("user_id", ASHLEY_USER_ID).eq("key", key).maybeSingle();
  if (error) throw new Error(error.message);
  const rec: any = data?.value && typeof data.value === "object" ? data.value : emptyWeek();
  if (!rec.meals) rec.meals = emptyWeek().meals;
  rec.shopping = (Array.isArray(rec.shopping) ? rec.shopping : [])
    .map((it: any) => typeof it === "string" ? { text: it, done: false, cat: "" } : it)
    .filter((it: any) => it && typeof it === "object");
  if (await carryShopping(key, rec)) await saveShopWeek(key, rec);
  return { key, rec };
}
/* Groceries nobody got carry into the new week (same rule as the planner's carryShoppingForward):
   the first time this week's list is read, unchecked items from the most recent earlier week on
   record (up to 4 weeks back) are copied in, skipping names already on the list. Checked items stay
   in the old week; rec.shopCarried marks the week so it happens once. Returns true if rec changed. */
const SHOP_CARRY_WEEKS = 4;
async function carryShopping(key: string, rec: any) {
  if (rec.shopCarried) return false;
  const mon = key.slice(6), keys: string[] = [];
  for (let i = 1; i <= SHOP_CARRY_WEEKS; i++) keys.push("meals-" + addDays(mon, -7 * i));
  const { data, error } = await admin.from("planner_data").select("key,value").eq("user_id", ASHLEY_USER_ID).in("key", keys);
  if (error) { console.error("shopping carry", error); return false; }
  const byKey: Record<string, any> = {};
  (data || []).forEach((r: any) => { if (r?.value) byKey[r.key] = r.value; });
  const src = keys.find((k) => byKey[k]);
  rec.shopCarried = src ? src.slice(6) : "none";
  const have = new Set(rec.shopping.map((it: any) => String(it.text || "").trim().toLowerCase()));
  for (let it of (src && Array.isArray(byKey[src].shopping) ? byKey[src].shopping : [])) {
    if (typeof it === "string") it = { text: it, done: false };
    if (!it || typeof it !== "object" || it.done) continue;
    const t = String(it.text || "").trim();
    if (!t || have.has(t.toLowerCase())) continue;
    rec.shopping.push({ text: t, done: false, cat: it.cat || "", carried: true });
    have.add(t.toLowerCase());
  }
  return true;
}
async function saveShopWeek(key: string, rec: unknown) {
  const { error } = await admin.from("planner_data")
    .upsert({ user_id: ASHLEY_USER_ID, key, value: rec, updated_at: new Date().toISOString() }, { onConflict: "user_id,key" });
  if (error) throw new Error(error.message);
}
function shopOut(key: string, rec: any) {
  return { week: key.slice(6), items: rec.shopping.map((it: any, i: number) => ({ i, text: String(it.text || ""), done: !!it.done, cat: it.cat || "", carried: !!it.carried }))
    .filter((it: any) => it.text.trim()) };
}
async function getShopping() { const { key, rec } = await shopWeek(); return shopOut(key, rec); }
async function addShopping(text: string) {
  text = text.replace(/\s+/g, " ").trim().slice(0, 80);
  if (!text) return json({ error: "Type an item first" }, 400);
  const { key, rec } = await shopWeek();
  const k = text.toLowerCase();
  const existing = rec.shopping.find((it: any) => String(it.text || "").trim().toLowerCase() === k);
  if (existing) existing.done = false;
  else rec.shopping.push({ text, done: false, cat: shopGuessDept(text) });
  if (Array.isArray(rec.shopRemoved)) rec.shopRemoved = rec.shopRemoved.filter((t: string) => t !== k);
  await saveShopWeek(key, rec);
  return json(shopOut(key, rec));
}
async function setShopping(i: number, text: string, done: boolean) {
  const { key, rec } = await shopWeek();
  let it = rec.shopping[i];
  // The planner may have changed the list since the board loaded it: match by name if the slot moved.
  if (!it || String(it.text || "").trim() !== text.trim()) it = rec.shopping.find((x: any) => String(x.text || "").trim() === text.trim());
  if (!it) return json({ error: "That item isn't on the list any more", ...shopOut(key, rec) }, 404);
  it.done = done;
  await saveShopWeek(key, rec);
  return json(shopOut(key, rec));
}

// Remove an item added by mistake. The removed name is noted in shopRemoved so an open planner
// page drops its copy instead of saving the item back.
async function delShopping(i: number, text: string) {
  const { key, rec } = await shopWeek();
  const t = text.trim();
  let idx = rec.shopping[i] && String(rec.shopping[i].text || "").trim() === t ? i : rec.shopping.findIndex((x: any) => String(x.text || "").trim() === t);
  if (idx < 0) return json(shopOut(key, rec));
  rec.shopping.splice(idx, 1);
  const k = t.toLowerCase();
  rec.shopRemoved = (Array.isArray(rec.shopRemoved) ? rec.shopRemoved : []).filter((x: string) => x !== k).concat([k]).slice(-50);
  await saveShopWeek(key, rec);
  return json(shopOut(key, rec));
}

/* ---- Verse of the day: YouVersion's daily pick, in the NLT ---- */
async function getVerse(refresh: boolean): Promise<unknown> {
  const today = centralToday();
  const { data: c } = await admin.from("planner_data").select("value").eq("user_id", ASHLEY_USER_ID).eq("key", "board_votd").maybeSingle();
  const cached: any = c?.value;
  if (!refresh && cached && cached.day === today && cached.text) return cached;
  // YouVersion's own verse-of-the-day list (the same pick bible.com shows), one entry per day of the year.
  const list = await fetch("https://nodejs.bible.com/api/moments/votd/3.1?version_id=" + VOTD_VERSION_ID, { headers: { "user-agent": UA } })
    .then((r) => r.ok ? r.json() : null).catch(() => null);
  const doy = Math.round((Date.parse(today + "T00:00:00Z") - Date.parse(today.slice(0, 4) + "-01-01T00:00:00Z")) / 86400000) + 1;
  const entry = (list?.votd || []).find((v: any) => v.day === doy);
  const usfms: string[] = (entry?.usfm || []).slice(0, 4);
  if (!usfms.length) { if (cached?.text) return cached; throw new Error("No verse of the day found"); }
  const parts: string[] = [];
  let first = "";
  for (const u of usfms) {
    const html = await fetch(`https://www.bible.com/bible/${VOTD_VERSION_ID}/${u}.${VOTD_VERSION}`, { headers: { "user-agent": UA } }).then((r) => r.ok ? r.text() : "").catch(() => "");
    const p = html.match(/<p class="text-16 md:text-20[^"]*">([\s\S]*?)<\/p>/);
    const og = html.match(/<meta property="og:description" content="([^"]*)"/);
    // The share description holds the verse (cut at ~200 chars); the page's verse paragraph has it whole.
    const ogT = decodeHtml((og && og[1]) || "").trim();
    const pT = decodeHtml(((p && p[1]) || "").replace(/<[^>]+>/g, "")).trim();
    const t = pT && ogT && pT.slice(0, 20) === ogT.slice(0, 20) ? pT : (ogT || pT);
    if (t) parts.push(t);
    if (!first) { const tt = html.match(/<meta property="og:title" content="([^"(]*?)\s*\(/); first = tt ? decodeHtml(tt[1]).trim() : ""; }
  }
  if (!parts.length) { if (cached?.text) return cached; throw new Error("Couldn't read the verse text"); }
  let ref = first || usfms[0];
  if (usfms.length > 1) { const last = usfms[usfms.length - 1].split("."); ref = ref.replace(/:(\d+)$/, (_m, v) => ":" + v + "-" + last[2]); }
  const out = { day: today, ref, version: VOTD_VERSION, text: parts.join(" "), usfm: usfms };
  await admin.from("planner_data").upsert({ user_id: ASHLEY_USER_ID, key: "board_votd", value: out, updated_at: new Date().toISOString() }, { onConflict: "user_id,key" });
  return out;
}
const VOTD_VERSION_ID = 116, VOTD_VERSION = "NLT"; // Ashley chose the NLT (Dec 12)
const UA = "Mozilla/5.0 (FamilyBoard)";
function decodeHtml(s: string) {
  return s.replace(/&#x([0-9a-f]+);/gi, (_m, h) => String.fromCharCode(parseInt(h, 16))).replace(/&#(\d+);/g, (_m, d) => String.fromCharCode(Number(d)))
    .replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&");
}

/* ---- Prayer wall + gratitude, shared by the planner's praying-hands tab and the board ----
   Stored on Ashley's planner_data rows "family_prayers" and "family_gratitude".
   The planner (Ashley or David, signed in) adds, answers and removes; the board reads
   them, and kids can heart a gratitude entry (a simple count on the entry). */
const DAVID_USER_ID = "f111c447-f1ef-49de-8e8a-637c312f78f0";
const PLANNER_USERS: Record<string, string> = { [ASHLEY_USER_ID]: "Ashley", [DAVID_USER_ID]: "David" };
async function plannerUser(req: Request): Promise<string | null> {
  const auth = req.headers.get("authorization") || "";
  const token = auth.replace(/^Bearer\s+/i, "");
  if (!token || token.split(".").length !== 3) return null;
  const { data } = await admin.auth.getUser(token).catch(() => ({ data: null as any }));
  const id = data?.user?.id;
  return id && PLANNER_USERS[id] ? PLANNER_USERS[id] : null;
}
async function readList(key: string): Promise<any[]> {
  const { data, error } = await admin.from("planner_data").select("value").eq("user_id", ASHLEY_USER_ID).eq("key", key).maybeSingle();
  if (error) throw new Error(error.message);
  return Array.isArray(data?.value) ? data!.value : [];
}
async function writeList(key: string, list: any[]) {
  const { error } = await admin.from("planner_data")
    .upsert({ user_id: ASHLEY_USER_ID, key, value: list, updated_at: new Date().toISOString() }, { onConflict: "user_id,key" });
  if (error) throw new Error(error.message);
}
const cleanText = (s: unknown, n = 400) => String(s || "").replace(/\s+/g, " ").trim().slice(0, n);
async function getFaith() {
  const [prayers, gratitude, verse] = await Promise.all([
    readList("family_prayers"), readList("family_gratitude"), getVerse(false).catch(() => null),
  ]);
  return { verse, prayers, gratitude };
}
async function faithAction(action: string, body: any, who: string | null) {
  const isPrayer = action.startsWith("prayer");
  const key = isPrayer ? "family_prayers" : "family_gratitude";
  // The board (no signed-in person) may only heart a gratitude entry or pray for a request.
  // Both are plain counters: every tap adds one (the board batches quick taps into n).
  if (!who && action !== "gratHeart" && action !== "prayerPray") return json({ error: "Sign in to the planner to change this" }, 403);
  const list = await readList(key);
  const id = String(body.id || "");
  const item = list.find((x: any) => x && x.id === id);
  if (action === "prayerAdd" || action === "gratAdd") {
    const text = cleanText(body.text);
    if (!text) return json({ error: "Type something first" }, 400);
    const entry: any = { id: crypto.randomUUID(), text, by: who, at: new Date().toISOString() };
    if (isPrayer) entry.answered = false; else entry.hearts = 0;
    list.unshift(entry);
  } else if (action === "prayerAnswered") {
    if (!item) return json({ error: "Not found" }, 404);
    item.answered = !!body.answered; item.answeredAt = item.answered ? new Date().toISOString() : null;
  } else if (action === "prayerDel" || action === "gratDel") {
    const i = list.indexOf(item);
    if (i < 0) return json({ error: "Not found" }, 404);
    list.splice(i, 1);
  } else if (action === "gratHeart" || action === "prayerPray") {
    if (!item) return json({ error: "Not found" }, 404);
    const n = Math.min(50, Math.max(1, Math.floor(Number(body.n) || 1)));
    const field = action === "gratHeart" ? "hearts" : "prayed";
    item[field] = (Number(item[field]) || 0) + n;
  } else return json({ error: "Unknown action" }, 400);
  await writeList(key, list.slice(0, 200));
  return json(await getFaith());
}
const FAMILY = ["Ashley", "David", ...KIDS];
const FAITH_ACTIONS = new Set(["kidTasks", "kidCreate", "faith", "verse", "prayerAdd", "prayerAnswered", "prayerDel", "gratAdd", "gratDel", "gratHeart", "prayerPray"]);

/* ---- Kids' chores from the planner (Ashley signed in): list David's kid-tagged tasks and
   create new ones fully tagged: owner David, project Home, Kid, Kid - Points. ---- */
const KID_TASK_PIPELINE = { hs_pipeline: "3d314325-1b2a-4225-9388-375f49c57ec3", hs_pipeline_stage: "af0e6a5c-2ea3-4c72-b69f-7c6cb3fdb591", hs_task_type: "TODO" };
const STATUS_LABELS: Record<string, string> = { NOT_STARTED: "Not Started", IN_PROGRESS: "In Progress", COMPLETED: "Completed", WAITING: "Waiting", DEFERRED: "Missed" };
async function listKidTasks(fromIso: string, toIso: string) {
  const rows = (await hsSearch([
    { propertyName: "hubspot_owner_id", operator: "EQ", value: DAVID_OWNER_ID },
    { propertyName: "kid", operator: "HAS_PROPERTY" },
    { propertyName: "hs_timestamp", operator: "BETWEEN", value: String(dayStartMs(fromIso)), highValue: String(dayEndMs(toIso)) },
  ], 10)).concat(await hsSearch([
    { propertyName: "hubspot_owner_id", operator: "EQ", value: DAVID_OWNER_ID },
    { propertyName: "kid", operator: "NOT_HAS_PROPERTY" },
    { propertyName: "kid__points", operator: "GT", value: "0" },
    { propertyName: "hs_timestamp", operator: "BETWEEN", value: String(dayStartMs(fromIso)), highValue: String(dayEndMs(toIso)) },
  ], 3));
  return rows.map((t: any) => {
    const k = kidOf(t.properties);
    const st = t.properties?.hs_task_status || "";
    return { id: t.id, kid: k?.kid || (isOpenJob(t.properties) ? "Anyone" : null), job: isOpenJob(t.properties), subject: k?.title || String(t.properties?.hs_task_subject || "").replace(/^\s*job\s*[:\-–—]\s*/i, "") || "Untitled task",
      done: st === "COMPLETED", status: STATUS_LABELS[st] || st, statusRaw: st, dueIso: centralDate(t.properties?.hs_timestamp),
      points: pointsOf(t.properties), routine: !!stepsOf(t.properties?.hs_task_body), repeating: isRepeating(t.properties), prize: isPrize(t.properties) };
  }).filter((t: any) => t.kid);
}
async function createKidTask(body: any) {
  const anyone = String(body.kid || "").toLowerCase() === "anyone"; // a pick-up job: no Kid until someone claims it
  const kid = anyone ? "" : KIDS.find((k) => k.toLowerCase() === String(body.kid || "").toLowerCase());
  const subject = cleanText(body.subject, 200);
  const dueIso = /^\d{4}-\d\d-\d\d$/.test(String(body.dueIso || "")) ? String(body.dueIso) : centralToday();
  const pts = body.points === "" || body.points === null || body.points === undefined ? null : Number(body.points);
  if ((!kid && !anyone) || !subject) return json({ error: "Pick a kid and type the task" }, 400);
  if (pts !== null && !Number.isFinite(pts)) return json({ error: "Points must be a number" }, 400);
  if (anyone && !(pts !== null && pts > 0)) return json({ error: "A pick-up job needs points" }, 400);
  const properties: Record<string, string> = {
    hs_task_subject: subject, hs_task_status: "NOT_STARTED", hs_task_priority: "MEDIUM",
    hs_timestamp: String(new Date(`${dueIso}T12:00:00${centralOffset(dueIso)}`).getTime()),
    hubspot_owner_id: DAVID_OWNER_ID, projectclient: "Home", ...KID_TASK_PIPELINE,
  };
  if (kid) properties.kid = kid;
  if (pts !== null) properties.kid__points = String(Math.round(pts));
  const r = await fetch("https://api.hubapi.com/crm/v3/objects/tasks", {
    method: "POST", headers: { Authorization: `Bearer ${HUBSPOT_TOKEN}`, "Content-Type": "application/json" },
    body: JSON.stringify({ properties }),
  });
  if (!r.ok) return json({ error: `HubSpot ${r.status}: ${(await r.text()).slice(0, 300)}` }, 502);
  const d = await r.json();
  return json({ success: true, task: { id: d.id, kid: kid || "Anyone", job: anyone, subject, done: false, status: "Not Started", statusRaw: "NOT_STARTED", dueIso, points: pts === null ? null : Math.round(pts), routine: false } });
}

/* ---- Routines: checklist steps come from the task's notes, one step per line ---- */
function stepsOf(body?: string | null): string[] | null {
  if (!body) return null;
  const text = String(body)
    .replace(/<\s*br\s*\/?>/gi, "\n").replace(/<\/(p|li|div|h\d)>/gi, "\n").replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'");
  const lines = text.split(/\n+/).map((l) => l.replace(/^\s*(?:[-*•▪◦]|\d+[.)]|\[\s?[xX]?\])\s*/, "").trim()).filter(Boolean);
  return lines.length >= 2 ? lines.slice(0, 20) : null;
}
async function setStep(taskId: string, step: number, done: boolean) {
  if (!/^\d+$/.test(String(taskId || "")) || !Number.isInteger(step) || step < 0) return json({ error: "Bad request" }, 400);
  const r = await fetch(`https://api.hubapi.com/crm/v3/objects/tasks/${taskId}?properties=${TASK_PROPS.join(",")}`, {
    headers: { Authorization: `Bearer ${HUBSPOT_TOKEN}` },
  });
  if (!r.ok) return json({ error: "Task not found" }, 404);
  const t = await r.json();
  if (t.properties?.hubspot_owner_id !== DAVID_OWNER_ID || !kidOf(t.properties)) return json({ error: "Not a family-board routine" }, 403);
  if (dueBeforeToday(t.properties)) return json({ error: "That routine was due on an earlier day" }, 409);
  const steps = stepsOf(t.properties?.hs_task_body);
  if (!steps || step >= steps.length) return json({ error: "No such step" }, 400);
  const today = centralToday();
  const { data: row } = await admin.from("board_routine_checks").select("steps").eq("task_id", taskId).eq("day", today).maybeSingle();
  const set = new Set<number>((row?.steps || []).filter((i: number) => i < steps.length));
  if (done) set.add(step); else set.delete(step);
  const ticked = [...set].sort((a, b) => a - b);
  const { error } = await admin.from("board_routine_checks").upsert({ task_id: taskId, day: today, steps: ticked, updated_at: new Date().toISOString() });
  if (error) throw error;
  // Whole routine done -> complete the HubSpot task (that's what earns the points); un-tick -> reopen it.
  const allDone = ticked.length === steps.length;
  const isCompleted = t.properties?.hs_task_status === "COMPLETED";
  if (allDone !== isCompleted) {
    const p = await fetch(`https://api.hubapi.com/crm/v3/objects/tasks/${taskId}`, {
      method: "PATCH",
      headers: { Authorization: `Bearer ${HUBSPOT_TOKEN}`, "Content-Type": "application/json" },
      body: JSON.stringify({ properties: { hs_task_status: allDone ? "COMPLETED" : "NOT_STARTED" } }),
    });
    if (!p.ok) return json({ error: `HubSpot ${p.status}: ${(await p.text()).slice(0, 200)}` }, 502);
  }
  return json({ success: true, steps: ticked, completed: allDone });
}

async function setChoreDone(taskId: string, done: boolean) {
  if (!/^\d+$/.test(String(taskId || ""))) return json({ error: "Bad taskId" }, 400);
  const r = await fetch(`https://api.hubapi.com/crm/v3/objects/tasks/${taskId}?properties=${TASK_PROPS.join(",")}`, {
    headers: { Authorization: `Bearer ${HUBSPOT_TOKEN}` },
  });
  if (!r.ok) return json({ error: "Task not found" }, 404);
  const t = await r.json();
  if (t.properties?.hubspot_owner_id !== DAVID_OWNER_ID) {
    return json({ error: "Not a family-board task" }, 403);
  }
  if (isPrize(t.properties)) return json({ error: "A parent okays prizes" }, 403);
  if (done && isOpenJob(t.properties)) return json({ error: "Pick up the job first" }, 409);
  if (dueBeforeToday(t.properties)) return json({ error: "That chore was due on an earlier day" }, 409);
  const p = await fetch(`https://api.hubapi.com/crm/v3/objects/tasks/${taskId}`, {
    method: "PATCH",
    headers: { Authorization: `Bearer ${HUBSPOT_TOKEN}`, "Content-Type": "application/json" },
    body: JSON.stringify({ properties: { hs_task_status: done ? "COMPLETED" : "NOT_STARTED" } }),
  });
  if (!p.ok) return json({ error: `HubSpot ${p.status}: ${(await p.text()).slice(0, 200)}` }, 502);
  return json({ success: true });
}

/* ---- Recipes (read-only) ---- */
/* ---- Planned meals: planner_data "meals-<Monday>".plan[day] (the Meal Plan, not the log) ----
   For each day from today, each planned meal's text plus any recipes whose name appears in it
   (the planner's "Add to meal plan" writes the recipe name), so the board can open them.
   The board places them at fixed times: breakfast 8 AM, lunch 12 PM, snacks 3 PM, dinner 6 PM. */
const DAY_KEYS = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"];
const MEAL_SLOTS = ["breakfast", "lunch", "snacks", "dinner"];
async function getDinners(days: number) {
  const today = centralToday();
  const isos = Array.from({ length: days }, (_v, i) => addDays(today, i));
  const keys = [...new Set(isos.map((d) => "meals-" + mondayOf(d)))];
  const [{ data: rows, error }, { data: recs, error: rErr }] = await Promise.all([
    admin.from("planner_data").select("key,value").eq("user_id", ASHLEY_USER_ID).in("key", keys),
    admin.from("recipes").select("id,name,thumb").eq("user_id", ASHLEY_USER_ID).range(0, 1999),
  ]);
  if (error) throw error;
  if (rErr) throw rErr;
  const byKey: Record<string, any> = {};
  (rows || []).forEach((r: any) => { byKey[r.key] = r.value; });
  const recipes = (recs || []).filter((r: any) => r.name && r.name.trim().length >= 3)
    .sort((a: any, b: any) => b.name.length - a.name.length);
  const matchRecipes = (text: string) => {
    let rest = text.toLowerCase();
    const found: any[] = [];
    recipes.forEach((r: any) => {
      const n = r.name.trim().toLowerCase();
      const at = rest.indexOf(n);
      if (at < 0) return;
      found.push({ id: r.id, name: r.name, thumb: r.thumb || null, at });
      rest = rest.slice(0, at) + " ".repeat(n.length) + rest.slice(at + n.length); // don't match "Rice" inside "Fried Rice"
    });
    found.sort((a, b) => a.at - b.at);
    return found.map(({ at: _a, ...r }) => r);
  };
  const dinners: Record<string, unknown> = {};
  const meals: Record<string, Record<string, unknown>> = {};
  isos.forEach((iso) => {
    const dow = (new Date(iso + "T12:00:00Z").getUTCDay() + 6) % 7;
    const day = byKey["meals-" + mondayOf(iso)]?.plan?.[DAY_KEYS[dow]] || {};
    MEAL_SLOTS.forEach((slot) => {
      const text = String(day[slot] || "").trim();
      if (!text) return;
      (meals[iso] = meals[iso] || {})[slot] = { text, recipes: matchRecipes(text) };
    });
    if (meals[iso]?.dinner) dinners[iso] = meals[iso].dinner;
  });
  return { today, dinners, meals };
}
async function getRecipes() {
  const { data, error } = await admin.from("recipes")
    .select("id,name,categories,favorite,rating,total_time,servings,thumb")
    .eq("user_id", ASHLEY_USER_ID).order("name").range(0, 1999);
  if (error) throw error;
  return data || [];
}
async function getRecipe(id: string) {
  const { data, error } = await admin.from("recipes")
    .select("id,name,categories,ingredients,directions,notes,servings,prep_time,cook_time,total_time,thumb")
    .eq("user_id", ASHLEY_USER_ID).eq("id", id).maybeSingle();
  if (error) throw error;
  if (!data) return null;
  const { data: ph } = await admin.from("recipe_photos").select("data").eq("recipe_id", id).eq("user_id", ASHLEY_USER_ID).maybeSingle();
  return { ...data, photo: ph?.data || null };
}

/* ---- Google access (Ashley's stored refresh token; cached ~50 min per instance) ---- */
let tokCache = { token: "", exp: 0 };
async function googleAccessToken(): Promise<string> {
  if (tokCache.token && Date.now() < tokCache.exp) return tokCache.token;
  const { data: row } = await admin.from("google_tokens").select("refresh_token").eq("user_id", ASHLEY_USER_ID).maybeSingle();
  if (!row?.refresh_token) throw new Error("No calendar connection on file. Sign in to the planner once to reconnect.");
  const tr = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: GOOGLE_CLIENT_ID, client_secret: GOOGLE_CLIENT_SECRET, refresh_token: row.refresh_token, grant_type: "refresh_token" }),
  });
  if (!tr.ok) throw new Error("Google token refresh failed");
  const { access_token, expires_in } = await tr.json();
  tokCache = { token: access_token, exp: Date.now() + Math.max(60, (Number(expires_in) || 3600) - 600) * 1000 };
  return access_token;
}

/* ---- Idle photo loop: images in the Drive folder "Family Board Photos" (read-only) ---- */
const PHOTO_FOLDER = "Family Board Photos";
let folderCache = { id: "", at: 0 };
async function driveGet(path: string, token: string) {
  const r = await fetch(`https://www.googleapis.com/drive/v3/${path}`, { headers: { Authorization: `Bearer ${token}` } });
  if (r.status === 401 || r.status === 403) {
    const e: any = new Error("Drive not connected"); e.needsConnect = true;
    e.reason = String((await r.json().catch(() => ({})))?.error?.message || r.status).slice(0, 200); throw e;
  }
  if (!r.ok) throw new Error(`Drive ${r.status}`);
  return r.json();
}
async function photoFolderId(token: string): Promise<string> {
  if (folderCache.id && Date.now() - folderCache.at < 30 * 60 * 1000) return folderCache.id;
  const q = `name = '${PHOTO_FOLDER}' and mimeType = 'application/vnd.google-apps.folder' and trashed = false`;
  const d = await driveGet(`files?q=${encodeURIComponent(q)}&fields=files(id)&pageSize=5&supportsAllDrives=true&includeItemsFromAllDrives=true`, token);
  folderCache = { id: d.files?.[0]?.id || "", at: Date.now() };
  return folderCache.id;
}
async function getPhotos() {
  try {
    const token = await googleAccessToken();
    const folder = await photoFolderId(token);
    if (!folder) return { photos: [], missingFolder: true };
    const photos: { id: string }[] = [];
    let pageToken = "";
    for (let i = 0; i < 5; i++) {
      const q = `'${folder}' in parents and mimeType contains 'image/' and trashed = false`;
      const d = await driveGet(`files?q=${encodeURIComponent(q)}&fields=nextPageToken,files(id)&pageSize=1000&supportsAllDrives=true&includeItemsFromAllDrives=true` +
        (pageToken ? `&pageToken=${pageToken}` : ""), token);
      (d.files || []).forEach((f: any) => photos.push({ id: f.id }));
      pageToken = d.nextPageToken || "";
      if (!pageToken) break;
    }
    return { photos };
  } catch (e) {
    // Drop the cached token so a fresh one (with Drive, once connected) is minted next time.
    if ((e as any).needsConnect) { tokCache = { token: "", exp: 0 }; return { photos: [], needsConnect: true, reason: (e as any).reason }; }
    throw e;
  }
}
async function getPhoto(id: string) {
  if (!/^[A-Za-z0-9_-]{10,}$/.test(id)) return json({ error: "Bad id" }, 400);
  const token = await googleAccessToken();
  const folder = await photoFolderId(token);
  const f = await driveGet(`files/${id}?fields=parents,mimeType,thumbnailLink&supportsAllDrives=true`, token);
  if (!folder || !(f.parents || []).includes(folder)) return json({ error: "Not a board photo" }, 403);
  let r: Response | null = null;
  // A 1600px rendition keeps the old wall-screen WebView fast (and turns iPhone HEIC into JPEG).
  if (f.thumbnailLink) {
    r = await fetch(String(f.thumbnailLink).replace(/=s\d+$/, "") + "=s1600", { headers: { Authorization: `Bearer ${token}` } });
    if (!r.ok) r = null;
  }
  if (!r) r = await fetch(`https://www.googleapis.com/drive/v3/files/${id}?alt=media&supportsAllDrives=true`, { headers: { Authorization: `Bearer ${token}` } });
  if (!r.ok) return json({ error: `Photo ${r.status}` }, 502);
  return new Response(r.body, { headers: { ...cors, "Content-Type": r.headers.get("content-type") || f.mimeType || "image/jpeg", "Cache-Control": "private, max-age=86400" } });
}

/* ---- Family/Home calendar ---- */
async function getCalendar(days = 7) {
  const access_token = await googleAccessToken();
  const today = centralToday();
  const last = addDays(today, days - 1);
  const params = new URLSearchParams({
    timeMin: new Date(dayStartMs(today)).toISOString(),
    timeMax: new Date(dayEndMs(last)).toISOString(),
    singleEvents: "true", orderBy: "startTime", maxResults: "250", timeZone: TZ,
  });
  const r = await fetch(`https://www.googleapis.com/calendar/v3/calendars/primary/events?${params}`, {
    headers: { Authorization: `Bearer ${access_token}` },
  });
  if (!r.ok) throw new Error(`Google Calendar ${r.status}`);
  const d = await r.json();
  const weather = await getWeather(access_token, params, today, days).catch((e) => { console.error("weather", e); return {}; });
  const events = (d.items || [])
    .filter((e: any) => e.status !== "cancelled" && CAL_COLORS[String(e.colorId || "")])
    .filter((e: any) => e.visibility !== "private" && e.visibility !== "confidential")
    .filter((e: any) => !SKIP_EVENT_TYPES.has(e.eventType) && !/^focus time\b/i.test(e.summary || ""))
    .map((e: any) => {
      const allDay = !!e.start?.date;
      return {
        title: e.summary || "Untitled",
        category: CAL_COLORS[String(e.colorId)],
        allDay,
        dateIso: allDay ? e.start.date : centralDate(e.start?.dateTime),
        endDateIso: allDay ? addDays(e.end?.date || e.start.date, -1) : centralDate(e.end?.dateTime),
        start: e.start?.dateTime || null,
        end: e.end?.dateTime || null,
        location: e.location || "",
      };
    });
  const { data: cel } = await admin.from("planner_data").select("value").eq("user_id", ASHLEY_USER_ID).eq("key", "celebrations").maybeSingle();
  const celebrations = (Array.isArray(cel?.value) ? cel!.value : [])
    .filter((c: any) => c && c.name && /^\d{4}-\d\d-\d\d$/.test(String(c.date)))
    .map((c: any) => ({ name: String(c.name), date: String(c.date) }));
  return { today, days, events, weather, celebrations };
}

async function getWeather(accessToken: string, params: URLSearchParams, today: string, days: number) {
  const out: Record<string, { icon: string; high: number | null; low: number | null; summary: string }> = {};
  const [cal, om] = await Promise.all([
    fetch(`https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(WEATHER_CAL_ID)}/events?${params}`, {
      headers: { Authorization: `Bearer ${accessToken}` },
    }).then((r) => (r.ok ? r.json() : { items: [] })),
    fetch(`https://api.open-meteo.com/v1/forecast?latitude=${WEATHER_LAT}&longitude=${WEATHER_LON}` +
      `&daily=temperature_2m_max,temperature_2m_min&temperature_unit=fahrenheit&timezone=${encodeURIComponent(TZ)}&forecast_days=${Math.min(16, days + 1)}`)
      .then((r) => (r.ok ? r.json() : null)).catch(() => null),
  ]);
  for (const e of cal.items || []) {
    const date = e.start?.date;
    if (!date) continue;
    const m = String(e.summary || "").match(/^\s*(\S+)\s+(-?\d+)\s*°/u);
    const summary = String(e.description || "").split("\n")[0].replace(/^\S+\s+/u, "").trim();
    out[date] = { icon: m ? m[1] : "", high: m ? Number(m[2]) : null, low: null, summary };
  }
  const dates: string[] = om?.daily?.time || [];
  dates.forEach((date, i) => {
    const lo = om.daily.temperature_2m_min?.[i], hi = om.daily.temperature_2m_max?.[i];
    if (!out[date]) out[date] = { icon: "", high: hi != null ? Math.round(hi) : null, low: null, summary: "" };
    if (lo != null) out[date].low = Math.round(lo);
  });
  return out;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ error: "POST only" }, 405);
  let action = "";
  try {
    const body = await req.json().catch(() => ({}));
    action = String(body.action || "");
    // Two ways in: the wall screen's device key (everything below), or a signed-in planner
    // user (Ashley or David) for the praying-hands tab only.
    const boardKey = req.headers.get("x-board-key") || "";
    const board = boardKey ? await keyIsValid(boardKey) : false;
    if (!board) {
      const who = FAITH_ACTIONS.has(action) ? await plannerUser(req) : null;
      if (!who) return json({ error: "Not authorized" }, 401);
      if (action === "faith") return json(await getFaith());
      if (action === "verse") return json(await getVerse(!!body.refresh));
      if (action === "kidTasks" || action === "kidCreate") {
        if (who !== "Ashley") return json({ error: "Only Ashley can assign kids' chores" }, 403);
        if (action === "kidCreate") return await createKidTask(body);
        const from = /^\d{4}-\d\d-\d\d$/.test(String(body.fromIso)) ? String(body.fromIso) : addDays(centralToday(), -14);
        const to = /^\d{4}-\d\d-\d\d$/.test(String(body.toIso)) ? String(body.toIso) : addDays(centralToday(), 30);
        return json({ today: centralToday(), tasks: await listKidTasks(from, to) });
      }
      // Adding from the planner: "From" can name another family member (a kid told Ashley).
      const from = (action === "prayerAdd" || action === "gratAdd") ? FAMILY.find((n) => n.toLowerCase() === String(body.by || "").toLowerCase()) : null;
      return await faithAction(action, body, from || who);
    }
    if (action === "ping") return json({ ok: true });
    if (action === "chores") return json(await getChores());
    if (action === "setStep") return await setStep(String(body.taskId), Number(body.step), !!body.done);
    if (action === "setDone") return await setChoreDone(String(body.taskId), !!body.done);
    if (action === "jobClaim") return await claimJob(String(body.id || ""), String(body.kid || ""));
    if (action === "jobGiveBack") return await giveBackJob(String(body.id || ""));
    if (action === "recipes") return json(await getRecipes());
    if (action === "dinners") return json(await getDinners(Math.min(14, Math.max(1, Number(body.days) || 7))));
    if (action === "recipe") return json(await getRecipe(String(body.id || "")));
    if (action === "points") return json(await getPoints());
    if (action === "redeem") return await redeemPrize(String(body.kid || ""), String(body.reward || ""));
    if (action === "redeemCancel") return await cancelPrize(String(body.id || ""));
    if (action === "photos") return json(await getPhotos());
    if (action === "photo") return await getPhoto(String(body.id || ""));
    if (action === "calendar") return json(await getCalendar(Math.min(14, Math.max(1, Number(body.days) || 7))));
    if (action === "shopping") return json(await getShopping());
    if (action === "shopAdd") return await addShopping(String(body.text || ""));
    if (action === "shopSet") return await setShopping(Number(body.i), String(body.text || ""), !!body.done);
    if (action === "shopDel") return await delShopping(Number(body.i), String(body.text || ""));
    if (action === "verse") return json(await getVerse(!!body.refresh));
    if (action === "faith") return json(await getFaith());
    if (action === "gratHeart" || action === "prayerPray") return await faithAction(action, body, null);
    if (action === "prayerAdd" || action === "gratAdd") {
      // No sign-in on the wall screen: whoever adds picks their name, which becomes "Added by".
      const by = FAMILY.find((n) => n.toLowerCase() === String(body.by || "").toLowerCase());
      if (!by) return json({ error: "Pick who is adding this" }, 400);
      return await faithAction(action, body, by);
    }
    return json({ error: "Unknown action" }, 400);
  } catch (e) {
    console.error(`family-board error [${action}]`, e);
    return json({ error: String((e as Error)?.message || e) }, 500);
  }
});
