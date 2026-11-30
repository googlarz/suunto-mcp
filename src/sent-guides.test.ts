import { test } from "node:test";
import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { annotateGuideList, compareWithStored, fileSentGuideStore, memorySentGuideStore, recordSentGuide, sentGuidesPath, type SentGuideStore } from "./sent-guides.js";
import { buildStrengthGuideJson, type StrengthPlan } from "./guide-zip.js";
import { shapeLaps } from "./laps.js";
import { buildDraft } from "./draft.js";

const PLAN: StrengthPlan = {
  title: "PUSH A",
  date: "2026-12-01",
  exercises: [
    { name: "Bench Press", detail: "60kg 2x8", sets: 2, restSec: 90 },
    { name: "Single Arm Cable Overhead Triceps Extension", detail: "15kg 2x12", sets: 2, restSec: 60 },
  ],
};
const SENT_AT = "2026-12-01T06:00:00.000Z";
const START = Date.parse("2026-12-01T17:00:00Z");

async function withDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "suunto-sent-"));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

// A countdown rest lasts its target; a stopwatch rest names it in its text ("90s target").
const restSeconds = (s: any): number => s.fields.find((f: any) => f.type === "stepDurationCountdown")?.value ?? parseInt(s.fields.find((f: any) => f.type === "text").value, 10);

// The laps a watch records for the guide: each step's text is the lap label. `steps` cuts the session short.
function workout(plan: StrengthPlan, o: { guide?: { id: string; name: string } | null; start?: number; steps?: number } = {}) {
  const steps = buildStrengthGuideJson(plan, "app").steps.slice(0, o.steps) as any[];
  const markers = steps.map((s, i) => ({ startTime: (o.start ?? START) + i * 60_000, totals: { duration: s.title.endsWith("REST") ? restSeconds(s) : 30, hr: { avg: 100, max: 120, min: 90 }, intervalNotes: s.fields.find((f: any) => f.type === "text").value } }));
  const guide = o.guide === undefined ? { id: "g1", name: plan.title } : o.guide;
  return {
    payload: {
      workoutKey: "5e1f7c0de000000000000001",
      startTime: o.start ?? START,
      timeOffsetInMinutes: 60,
      extensions: [{ type: "ManualLapStreamExtension", markers }, { type: "SummaryExtension", apps: guide ? [guide] : [] }],
    },
  };
}
async function stored(plan: StrengthPlan = PLAN, id: string | null = "g1", sentAt = SENT_AT, store: SentGuideStore = memorySentGuideStore()) {
  assert.deepEqual(await recordSentGuide(store, plan, id, new Date(sentAt)), { saved: true });
  return store;
}

test("the path is under ~/.suunto-mcp and SUUNTO_SENT_GUIDES_PATH moves it", () => {
  const saved = process.env.SUUNTO_SENT_GUIDES_PATH;
  try {
    delete process.env.SUUNTO_SENT_GUIDES_PATH;
    assert.match(sentGuidesPath(), /\.suunto-mcp[/\\]sent-guides\.json$/);
    process.env.SUUNTO_SENT_GUIDES_PATH = "/tmp/x.json";
    assert.equal(sentGuidesPath(), "/tmp/x.json");
  } finally {
    if (saved === undefined) delete process.env.SUUNTO_SENT_GUIDES_PATH;
    else process.env.SUUNTO_SENT_GUIDES_PATH = saved;
  }
});

test("the file: version 1, 0600 in a 0700 folder, atomic, keeps every send, truncated names with the full one beside them", async () => {
  await withDir(async (dir) => {
    const path = join(dir, "sub", "sent-guides.json");
    const store = fileSentGuideStore(path);
    await stored(PLAN, "g1", SENT_AT, store);
    await stored(PLAN, "g1", "2026-12-01T07:00:00.000Z", store);
    const doc = JSON.parse(await readFile(path, "utf8"));
    assert.equal(doc.version, 1);
    assert.equal(doc.guides.length, 2);
    const ex = doc.guides[0].exercises[1];
    assert.equal(ex.fullName, PLAN.exercises[1].name);
    assert.ok(ex.name.length < ex.fullName.length && ex.fullName.startsWith(ex.name));
    if (process.platform !== "win32") {
      assert.equal((await stat(path)).mode & 0o777, 0o600);
      assert.equal((await stat(join(dir, "sub"))).mode & 0o777, 0o700);
    }
    assert.deepEqual(await readdir(join(dir, "sub")), ["sent-guides.json"], "no temp file left");
  });
});

test("records made at once are all kept", async () => {
  await withDir(async (dir) => {
    const store = fileSentGuideStore(join(dir, "s.json"));
    await Promise.all(["a", "b", "c", "d"].map((id) => recordSentGuide(store, PLAN, id, new Date(SENT_AT))));
    assert.equal((await store.load())!.guides.length, 4);
  });
});

test("a damaged, newer-version or foreign file is refused and left untouched", async () => {
  await withDir(async (dir) => {
    const path = join(dir, "s.json");
    const entry = { id: "g1", date: "2026-12-01", title: "t", sentAt: SENT_AT, restMode: "countdown", lapGranularity: "perSet", exercises: [{ name: "a", detail: "b", sets: 1 }] };
    const cases: [string, RegExp][] = [
      ["{nope", /not valid JSON/],
      [JSON.stringify({ version: 2, guides: [] }), /version 2/],
      [JSON.stringify({ guides: [] }), /version/],
      [JSON.stringify({ version: 1, guides: [], extra: 1 }), /extra/],
      [JSON.stringify({ version: 1, guides: [{ ...entry, surprise: 1 }] }), /surprise/],
      [JSON.stringify({ version: 1, guides: [{ ...entry, date: "2026-02-31" }] }), /date/],
      [JSON.stringify({ version: 1, guides: [{ ...entry, exercises: [{ name: "a", detail: "b", sets: "1" }] }] }), /sets/],
    ];
    for (const [raw, pattern] of cases) {
      await writeFile(path, raw);
      await chmod(path, 0o600);
      const r = await recordSentGuide(fileSentGuideStore(path), PLAN, "g2", new Date(SENT_AT));
      assert.equal(r.saved, false, raw);
      assert.match((r as { error: string }).error, pattern);
      assert.equal(await readFile(path, "utf8"), raw);
    }
    await writeFile(path, JSON.stringify({ version: 1, guides: [entry] }));
    assert.equal((await fileSentGuideStore(path).load())!.guides.length, 1);
  });
});

const listRow = (extra: Record<string, unknown> = {}) => ({ id: "g1", name: "PUSH A", localDate: "2026-12-01", modificationTime: Date.parse(SENT_AT), owner: "app", ...extra });

test("list_guides: known guides get the latest sent exercises; the Suunto fields stay", async () => {
  const store = await stored();
  await stored({ ...PLAN, exercises: [{ name: "Dip", detail: "BW 3x8", sets: 3, restSec: 60 }] }, "g1", "2026-12-01T07:00:00.000Z", store);
  const list = { error: null, payload: [listRow({ modificationTime: Date.parse("2026-12-01T07:00:00.000Z") }), listRow({ id: "unknown" })], metadata: {} };
  const out: any = await annotateGuideList(structuredClone(list), store);
  assert.deepEqual(out.payload[0].sentExercises, [{ name: "Dip", detail: "BW 3x8", sets: 3, restSec: 60 }]);
  assert.equal(out.payload[0].sentAt, "2026-12-01T07:00:00.000Z");
  assert.deepEqual(out.payload[1], list.payload[1]);
  assert.equal(out.payload[0].owner, "app");
  assert.deepEqual(await annotateGuideList([listRow()], await stored()).then((l: any) => l[0].sentExercises.length), 2, "a bare array works too");
});

test("list_guides: nothing is attached to a guide changed since it was recorded", async () => {
  const store = await stored();
  for (const change of [{ modificationTime: Date.parse(SENT_AT) + 3_600_000 }, { name: "Intervals" }, { localDate: "2026-12-05" }]) {
    const out: any = await annotateGuideList([listRow(change)], store);
    assert.ok(!("sentExercises" in out[0]), JSON.stringify(change));
  }
});

test("list_guides: a damaged store does not fail the list; the reason is reported", async () => {
  const broken: SentGuideStore = { load: async () => { throw new Error("damaged file"); }, save: async () => {} };
  const out: any = await annotateGuideList({ payload: [listRow()] }, broken);
  assert.equal(out.payload.length, 1);
  assert.match(out.sentExercisesError, /damaged file/);
});

const compare = (data: any, store: SentGuideStore, plan?: any) => compareWithStored(shapeLaps(data), "2026-12-01", plan, store);

test("compare: without a plan argument the stored plan of that guide is used, truncated names included", async () => {
  const store = await stored();
  const out: any = await compare(workout(PLAN), store);
  assert.deepEqual([out.storedPlan.used, out.storedPlan.sentAt], [true, SENT_AT]);
  assert.deepEqual(out.exercises.map((e: any) => e.plan), [0, 1]);
  assert.deepEqual(out.deviations.filter((d: any) => d.basis === "plan"), []);
  const early: any = await compare(workout(PLAN, { steps: 4 }), store);
  assert.equal(early.storedPlan.used, true);
  assert.ok(early.deviations.some((d: any) => d.code === "missing-exercise"), "the stored plan shows what was not reached");
  const byName: any = await compare(workout(PLAN, { guide: { id: "zzz", name: "PUSH A" } }), store);
  assert.equal(byName.storedPlan.used, true);
});

test("compare: an explicit plan wins and the result is shaped as before", async () => {
  const out: any = await compare(workout(PLAN), await stored(), [{ name: "Bench Press", sets: 2 }]);
  assert.ok(!("storedPlan" in out));
});

test("compare: why a stored plan was not used", async () => {
  const cases: [string, any, SentGuideStore, RegExp][] = [
    ["nothing stored", workout(PLAN), memorySentGuideStore(), /no stored plan/i],
    ["other date", workout(PLAN), await stored({ ...PLAN, date: "2026-11-24" }), /no stored plan/i],
    ["other guide", workout(PLAN, { guide: { id: "zzz", name: "LEGS" } }), await stored(), /no stored plan/i],
    ["no guide on the workout", workout(PLAN, { guide: null }), await stored(), /which guide/i],
    ["sent afterwards", workout(PLAN), await stored(PLAN, "g1", "2026-12-01T20:00:00.000Z"), /after the workout started/i],
    ["other exercises ran", workout(PLAN), await stored({ ...PLAN, exercises: [{ name: "Deadlift", detail: "100kg 3x5", sets: 3, restSec: 90 }] }), /does not match/i],
    ["damaged store", workout(PLAN), { load: async () => { throw new Error("damaged file"); }, save: async () => {} }, /damaged file/],
  ];
  for (const [label, data, store, pattern] of cases) {
    const out: any = await compare(data, store);
    assert.equal(out.storedPlan.used, false, label);
    assert.match(out.storedPlan.note, pattern, label);
    assert.deepEqual(out.deviations.filter((d: any) => d.basis === "plan"), [], label);
  }
});

const ex = (sets: number, restSec: number, detail = "60kg 2x8", name = "Bench Press") => ({ name, detail, sets, restSec });
const ROW = ex(2, 60, "40kg 2x8", "Row");
const version = (...exercises: StrengthPlan["exercises"]): StrengthPlan => ({ ...PLAN, exercises });
async function history(...plans: StrengthPlan[]) {
  const store = memorySentGuideStore();
  for (const [i, p] of plans.entries()) await stored(p, "g1", `2026-12-01T0${i + 1}:00:00.000Z`, store);
  return store;
}
const planDeviations = (out: any) => out.deviations.filter((d: any) => d.basis === "plan");

test("compare: the watch ran an earlier version: that one is used, not the newest", async () => {
  const ran = version(ex(3, 90), ROW);
  const others: [string, StrengthPlan][] = [
    ["sets", version(ex(2, 90), ROW)],
    ["rest", version(ex(3, 60), ROW)],
    ["load", version(ex(3, 90, "62.5kg 3x8"), ROW)],
    ["order", version(ROW, ex(3, 90))],
    ["added exercise", version(ex(3, 90), ROW, ex(2, 60, "BW 2x10", "Dip"))],
    ["dropped exercise", version(ex(3, 90))],
    ["per exercise", { ...ran, lapGranularity: "perExercise" }],
  ];
  for (const restMode of ["countdown", "stopwatch"] as const) {
    for (const [label, newer] of others) {
      const out: any = await compare(workout({ ...ran, restMode }), await history({ ...ran, restMode }, { ...newer, restMode }));
      assert.deepEqual([out.storedPlan.used, out.storedPlan.sentAt], [true, "2026-12-01T01:00:00.000Z"], `${restMode}: ${label}`);
      assert.deepEqual(planDeviations(out), [], `${restMode}: ${label}`);
      const only: any = await compare(workout({ ...ran, restMode }), await history({ ...newer, restMode }));
      assert.equal(only.storedPlan.used, false, `${restMode}: ${label} alone`);
      assert.match(only.storedPlan.note, /does not match/);
      assert.deepEqual(planDeviations(only), [], `${restMode}: ${label} alone`);
    }
  }
});

test("compare: a session cut short that two differing versions fit is not checked against either", async () => {
  const ran = version(ex(2, 90), ROW);
  const longer = version(ex(2, 90), ROW, ex(2, 60, "BW 2x10", "Dip"));
  const out: any = await compare(workout(ran, { steps: 4 }), await history(ran, longer));
  assert.equal(out.storedPlan.used, false);
  assert.match(out.storedPlan.note, /more than one/);
  const same: any = await compare(workout(ran, { steps: 4 }), await history(ran, ran));
  assert.deepEqual([same.storedPlan.used, same.storedPlan.sentAt], [true, "2026-12-01T02:00:00.000Z"], "identical versions are one plan");
});

test("draft_session_log uses the stored plan when no plan is given and says so", async () => {
  const client = { listWorkouts: async () => [], getWorkoutWithExtensions: async () => workout(PLAN, { steps: 4 }), getWorkoutFit: async () => Buffer.alloc(0) };
  const parse = async () => { throw new Error("no fit"); };
  const out: any = await buildDraft(client as any, { workoutKey: "5e1f7c0de000000000000001" }, { parse: parse as any, sentGuides: await stored() });
  assert.equal(out.storedPlan.used, true);
  assert.ok(out.sessionIssues.some((i: any) => i.code === "missing-exercise"));
  const none: any = await buildDraft(client as any, { workoutKey: "5e1f7c0de000000000000001" }, { parse: parse as any, sentGuides: memorySentGuideStore() });
  assert.equal(none.storedPlan.used, false);
});
