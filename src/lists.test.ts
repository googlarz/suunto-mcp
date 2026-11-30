import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { SuuntoClient, workoutDate } from "./api.js";
import { workoutWindow, shapeWorkoutList } from "./workout-list.js";
import { sportName } from "./sports.js";
import { argumentWarnings } from "./misuse.js";
import { CORE_TOOLS } from "./tool-meta.js";

// ---------- date windows ----------

// 23:30 local on 2026-11-30 at UTC+1, and 00:30 local on 12-01
const late = { workoutKey: "late", startTime: Date.parse("2026-11-30T22:30:00Z"), timeOffsetInMinutes: 60 };
const next = { workoutKey: "next", startTime: Date.parse("2026-11-30T23:30:00Z"), timeOffsetInMinutes: 60 };
const early = { workoutKey: "early", startTime: Date.parse("2026-11-29T23:30:00Z"), timeOffsetInMinutes: 60 };
const prev = { workoutKey: "prev", startTime: Date.parse("2026-11-29T22:30:00Z"), timeOffsetInMinutes: 60 };
const rows = [next, late, early, prev];

// the real paging code over a fake transport that filters like Suunto's list (since/until on startTime)
function fakeClient(all: any[], seen: URLSearchParams[] = []) {
  const c = new SuuntoClient({} as any);
  (c as any).json = async (path: string) => {
    const q = new URLSearchParams(path.split("?")[1]);
    seen.push(q);
    const since = q.has("since") ? Number(q.get("since")) : -Infinity;
    const until = q.has("until") ? Number(q.get("until")) : Infinity;
    const offset = Number(q.get("offset"));
    return { payload: all.filter((w) => w.startTime >= since && w.startTime <= until).slice(offset, offset + Number(q.get("limit"))) };
  };
  return c;
}
const keys = async (from?: string, to?: string, limit = 25) =>
  (await fakeClient(rows).listWorkouts({ ...workoutWindow(from, to), limit })).payload.map((w: any) => w.workoutKey);

test("date-only from/to cover the whole local day of the workout", async () => {
  assert.deepEqual(await keys("2026-11-30", "2026-11-30"), ["late", "early"]);
  assert.deepEqual(await keys(undefined, "2026-11-30"), ["late", "early", "prev"]);
  assert.deepEqual(await keys("2026-11-30"), ["next", "late", "early"]);
});

test("date-only limit counts only rows inside the days", async () => {
  assert.deepEqual(await keys(undefined, "2026-11-29", 1), ["prev"]);
  const many = Array.from({ length: 60 }, (_, i) => ({ ...next, workoutKey: `n${i}` }));
  const res = await fakeClient([...many, prev]).listWorkouts({ ...workoutWindow(undefined, "2026-11-30"), limit: 1 });
  assert.deepEqual(res.payload.map((w: any) => w.workoutKey), ["prev"], "pages past the neighbouring day's rows");
  assert.equal(res.metadata.count, 1);
  assert.equal(workoutDate(prev), "2026-11-29");
});

test("full timestamps are passed through unchanged", () => {
  const w = workoutWindow("2026-11-30T10:00:00Z", "2026-11-30T12:00:00+01:00");
  assert.equal(w.since, Date.parse("2026-11-30T10:00:00Z"));
  assert.equal(w.until, Date.parse("2026-11-30T12:00:00+01:00"));
  assert.equal(w.keep, undefined);
  assert.deepEqual(workoutWindow(), { since: undefined, until: undefined, keep: undefined, reversed: false });
});

test("a reversed range is detected", () => {
  assert.equal(workoutWindow("2026-11-30", "2026-11-29").reversed, true);
  assert.equal(workoutWindow("2026-11-30", "2026-11-30").reversed, false);
  assert.equal(workoutWindow("2026-11-30T12:00:00Z", "2026-11-30T10:00:00Z").reversed, true);
  assert.equal(workoutWindow("2026-11-30T12:00:00Z", "2026-11-30").reversed, false);
});

// ---------- items ----------

test("sport names come from the official table; unknown ids are omitted", () => {
  assert.equal(sportName(1), "Running");
  assert.equal(sportName(23), "Gym");
  assert.equal(sportName(121), "Yoga");
  for (const id of [89, 122, -1, undefined, "1", "toString"]) assert.equal(sportName(id), undefined, String(id));
});

test("list items gain sport and localStartTime and keep every original field", () => {
  const w = { ...late, activityId: 23, summary: { a: 1 } };
  const [item] = shapeWorkoutList({ payload: [w] }).payload;
  assert.deepEqual(item, { ...w, sport: "Gym", localStartTime: "2026-11-30T23:30:00+01:00" });
  const [west] = shapeWorkoutList({ payload: [{ ...late, timeOffsetInMinutes: -210 }] }).payload;
  assert.equal(west.localStartTime, "2026-11-30T19:00:00-03:30");
});

test("nothing is made up: no offset, no start time or unknown activity means no field", () => {
  const [item] = shapeWorkoutList({ payload: [{ workoutKey: "k", activityId: 89, startTime: 1 }] }).payload;
  assert.deepEqual(item, { workoutKey: "k", activityId: 89, startTime: 1 });
});

test("compact items hold only the short field list", () => {
  const w = {
    ...late, activityId: 1, totalTime: 60, totalDistance: 5, totalAscent: 1, totalDescent: 2, energyConsumption: 3,
    hrdata: { avg: 120, max: 190, workoutAvgHR: 120, workoutMaxHR: 150 }, tss: { trainingStressScore: 4 }, tssList: [], summary: {}, extensions: [],
  };
  const res = shapeWorkoutList({ payload: [w], metadata: { count: 1 } }, true);
  assert.deepEqual(res.metadata, { count: 1 });
  assert.deepEqual(res.payload[0], {
    workoutKey: "late", activityId: 1, sport: "Running", startTime: late.startTime, localStartTime: "2026-11-30T23:30:00+01:00",
    totalTime: 60, totalDistance: 5, totalAscent: 1, totalDescent: 2, energyConsumption: 3, hrdata: { avg: 120, workoutMaxHR: 150 }, tss: { trainingStressScore: 4 },
  });
});

// ---------- warnings ----------

const schema = { type: "object", properties: { from: {}, to: {}, limit: {}, workoutKey: {} } };

test("unknown parameters are named with a suggestion", () => {
  assert.deepEqual(argumentWarnings(schema, { from: "a", to: "b" }), []);
  const [w] = argumentWarnings(schema, { workout_key: "x", end: "y", zzz: 1 });
  assert.match(w, /"workout_key" \(did you mean "workoutKey"\?\)/);
  assert.match(w, /"end" \(did you mean "to"\?\)/);
  assert.match(w, /"zzz"(?! \()/);
  assert.match(w, /ignored/);
  assert.match(argumentWarnings({ type: "object", properties: {} }, { x: 1 })[0], /takes no parameters/);
  assert.ok(argumentWarnings(schema, { ["k".repeat(5000)]: 1 })[0].length < 500, "long names are cut");
});

// ---------- the real server, demo mode, no network ----------

async function withServer(extraEnv: Record<string, string>, fn: (rpc: (method: string, params?: unknown) => Promise<any>) => Promise<void>) {
  const cwd = await mkdtemp(join(tmpdir(), "suunto-lists-"));
  const env = {
    ...(Object.fromEntries(Object.entries(process.env).filter(([k, v]) => v !== undefined && !k.startsWith("SUUNTO_") && k !== "PORT")) as Record<string, string>),
    SUUNTO_DEMO: "1",
    FETCH_LOG: join(cwd, "fetch.log"),
    ...extraEnv,
  };
  const throwingFetch = new URL("../test-fixtures/throwing-fetch.mjs", import.meta.url).href;
  const child = spawn(process.execPath, ["--import", throwingFetch, fileURLToPath(new URL("./index.js", import.meta.url))], { cwd, env, stdio: ["pipe", "pipe", "ignore"] });
  const pending = new Map<number, (msg: any) => void>();
  createInterface({ input: child.stdout }).on("line", (line) => {
    const msg = JSON.parse(line);
    pending.get(msg.id)?.(msg);
  });
  let nextId = 1;
  const rpc = (method: string, params: unknown = {}) =>
    new Promise<any>((resolve, reject) => {
      const id = nextId++;
      const timer = setTimeout(() => reject(new Error(`no response to ${method} within 20s`)), 20_000);
      pending.set(id, (msg) => {
        clearTimeout(timer);
        resolve(msg.result);
      });
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  try {
    await rpc("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "lists", version: "1" } });
    await fn(rpc);
  } finally {
    child.kill();
    await rm(cwd, { recursive: true, force: true });
  }
}

test("server: date-only `to` includes its day; sport, compact and warnings work", async () => {
  await withServer({}, async (rpc) => {
    const call = (name: string, args: object = {}) => rpc("tools/call", { name, arguments: args });
    const all = await call("list_workouts", { limit: 5 });
    assert.equal(all.content.length, 1, "no warning on a good call");
    const [first] = JSON.parse(all.content[0].text).payload;
    assert.ok(first.sport && first.localStartTime);
    const day = first.localStartTime.slice(0, 10);
    const oneDay = JSON.parse((await call("list_workouts", { from: day, to: day })).content[0].text).payload;
    assert.ok(oneDay.some((w: any) => w.workoutKey === first.workoutKey));
    assert.ok(oneDay.every((w: any) => w.localStartTime.startsWith(day)));

    const compact = JSON.parse((await call("list_workouts", { limit: 1, compact: true })).content[0].text);
    assert.equal(compact.demo, true);
    assert.equal(compact.payload[0].summary, undefined);

    const typo = await call("list_workouts", { limit: 1, sportt: "x" });
    assert.notEqual(typo.isError, true);
    assert.equal(JSON.parse(typo.content[0].text).payload.length, 1);
    assert.match(typo.content[1].text, /^Warning: .*"sportt"/);

    const reversed = await call("list_workouts", { from: "2026-11-30", to: "2026-11-01" });
    assert.notEqual(reversed.isError, true);
    assert.deepEqual(JSON.parse(reversed.content[0].text).payload, []);
    assert.match(reversed.content[1].text, /^Warning: .*after/);

    const stats = await call("get_daily_activity_statistics", { from: "2026-11-30T00:00:00", to: "2026-11-01T00:00:00" });
    assert.ok(stats.content.some((c: any) => /^Warning: .*after/.test(c.text)));

    const bad = await call("get_workout", { workout_key: "x" });
    assert.equal(bad.isError, true);
    assert.match(bad.content.at(-1).text, /did you mean "workoutKey"/);
  });
});

test("server: SUUNTO_CORE_TOOLS=1 lists the core set; other tools stay callable", async () => {
  let full: string[] = [];
  await withServer({}, async (rpc) => {
    full = (await rpc("tools/list")).tools.map((t: any) => t.name);
  });
  assert.equal(CORE_TOOLS.size, 31);
  for (const name of ["set_plan", "get_plan", "propose_next_week", "push_week_plan", "queue_adjustment", "list_approvals", "resolve_approval", "forecast_training_load", "get_daily_activity", "list_sleep", "get_recovery", "get_daily_activity_statistics", "get_workout_fit"]) assert.ok(CORE_TOOLS.has(name), name);
  assert.ok(full.length > 31);
  await withServer({ SUUNTO_CORE_TOOLS: "1" }, async (rpc) => {
    const listed = (await rpc("tools/list")).tools.map((t: any) => t.name);
    assert.deepEqual([...listed].sort(), [...CORE_TOOLS].sort());
    assert.ok(!listed.includes("list_routes"));
    const r = await rpc("tools/call", { name: "get_data_overview", arguments: {} });
    assert.notEqual(r.isError, true, r.content[0].text);
  });
});
