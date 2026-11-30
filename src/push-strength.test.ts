import { test } from "node:test";
import assert from "node:assert/strict";
import { pushStrengthGuide, type GuideClient } from "./push-strength.js";
import { buildStrengthGuideJson, buildStrengthGuideZip } from "./guide-zip.js";
import { memorySentGuideStore, type SentGuideStore } from "./sent-guides.js";
import { planWeek } from "./week-plan.js";
import { memoryApprovalStore, queueAdjustment, resolveApproval } from "./approvals.js";

const DATE = "2026-12-01";
const PLAN = {
  title: "PUSH A",
  date: DATE,
  exercises: [
    { name: "Bench Press", detail: "60kg 3x8", sets: 3, restSec: 90, alt: "Dumbbell Press 22kg 3x10" },
    { name: "Overhead Press", detail: "35kg 3x8", sets: 3, restSec: 90 },
  ],
};
const row = (id: string, extra: Record<string, unknown> = {}) => ({ id, name: `old ${id}`, owner: "app", localDate: DATE, modificationTime: 1, ...extra });

interface Fake extends GuideClient {
  rows: any[];
  calls: string[];
  deleted: string[];
}
function fake(rows: any[] = [], o: { pushError?: string; verified?: boolean; deleteError?: string; listError?: string; noId?: boolean } = {}): Fake {
  const f: Fake = {
    rows,
    calls: [],
    deleted: [],
    async listGuides() {
      f.calls.push("list");
      if (o.listError) throw new Error(o.listError);
      return { error: null, payload: structuredClone(f.rows), metadata: {} };
    },
    async pushGuideVerified(_zip, _name, guideId) {
      f.calls.push(`push ${guideId ?? "new"}`);
      if (o.pushError) throw new Error(o.pushError);
      return { data: o.noId ? {} : { id: guideId ?? "fresh" }, check: { verified: o.verified !== false } };
    },
    async deleteGuide(id) {
      f.calls.push(`delete ${id}`);
      if (o.deleteError === id) throw new Error("boom");
      f.deleted.push(id);
    },
  };
  return f;
}
const run = (client: Fake, args: Record<string, unknown> = {}, store: SentGuideStore = memorySentGuideStore()) =>
  pushStrengthGuide({ ...PLAN, ...args }, { client, appName: "app", store, now: new Date("2026-12-01T06:00:00Z") });

test("without replaceDate: one push, no list, no delete, no replace fields", async () => {
  const c = fake([row("a")]);
  const r: any = await run(c);
  assert.deepEqual(c.calls, ["push new"]);
  assert.equal(r.id, "fresh");
  assert.deepEqual(["replaced", "overwritten", "leftAlone"].filter((k) => k in r), []);
  assert.deepEqual(r.check, { verified: true });
  assert.match(r.nextStep, /next normal Suunto app sync/);
});

test("replaceDate: overwrites the newest own guide of the date, deletes the other duplicates after the push", async () => {
  const c = fake([row("a", { modificationTime: 1 }), row("b", { modificationTime: 3 }), row("c", { modificationTime: 2 }), row("other-day", { localDate: "2026-12-02" })]);
  const r: any = await run(c, { replaceDate: true });
  assert.deepEqual(c.calls, ["list", "push b", "delete c", "delete a"]);
  assert.deepEqual(r.overwritten, { id: "b", name: "old b" });
  assert.deepEqual(r.replaced, [{ id: "c", name: "old c" }, { id: "a", name: "old a" }]);
  assert.deepEqual(r.leftAlone, [], "another day's guide is neither touched nor reported");
});

test("replaceDate with nothing there: creates a new guide and deletes nothing", async () => {
  const c = fake([row("x", { localDate: "2026-11-01" })]);
  const r: any = await run(c, { replaceDate: true });
  assert.deepEqual(c.calls, ["list", "push new"]);
  assert.deepEqual([r.overwritten, r.replaced, r.leftAlone], [null, [], []]);
});

test("replaceDate leaves alone and reports: other owner, no owner, several dates, unclear date, no date", async () => {
  const c = fake([
    row("foreign", { owner: "someone-else" }),
    row("noowner", { owner: null }),
    row("array", { localDate: [DATE, "2026-12-03"] }),
    row("single-array", { localDate: [DATE] }),
    row("range", { localDate: `${DATE}/2026-12-07` }),
    row("stamp", { localDate: `${DATE}T00:00:00Z` }),
    row("nodate", { localDate: null }),
    row("other-range", { localDate: "2026-11-28/2026-12-05" }), // may cover the date without naming it
    row("nodate-foreign", { localDate: null, owner: "someone-else" }),
    row("case", { owner: "APP" }),
  ]);
  const r: any = await run(c, { replaceDate: true });
  assert.deepEqual(c.calls, ["list", "push new"]);
  assert.deepEqual(r.replaced, []);
  assert.deepEqual(r.leftAlone.map((g: any) => g.id).sort(), ["array", "case", "foreign", "nodate", "noowner", "other-range", "range", "single-array", "stamp"]);
  assert.ok(r.leftAlone.every((g: any) => typeof g.reason === "string" && g.reason.length > 0));
});

test("replaceDate: a failed push deletes nothing", async () => {
  const c = fake([row("a"), row("b")], { pushError: "Suunto API 500" });
  const store = memorySentGuideStore();
  await assert.rejects(run(c, { replaceDate: true }, store), /Suunto API 500/);
  assert.deepEqual(c.deleted, []);
  assert.equal(await store.load(), null, "nothing recorded for a push that failed");
});

test("replaceDate: an unverified push deletes nothing and says so", async () => {
  const c = fake([row("a", { modificationTime: 2 }), row("b")], { verified: false });
  const r: any = await run(c, { replaceDate: true });
  assert.deepEqual(c.deleted, []);
  assert.deepEqual(r.replaced, []);
  assert.deepEqual(r.leftAlone.map((g: any) => g.id), ["b"]);
  assert.match(r.leftAlone[0].reason, /not verified/);
});

test("replaceDate: an unreadable guide list stops before anything is pushed or deleted", async () => {
  const c = fake([row("a")], { listError: "rate limit" });
  await assert.rejects(run(c, { replaceDate: true }), /nothing was pushed or deleted.*rate limit/i);
  assert.deepEqual(c.calls, ["list"]);
});

test("replaceDate: a delete that fails is reported, the others still go, and the push is a success", async () => {
  const c = fake([row("a", { modificationTime: 9 }), row("b"), row("c")], { deleteError: "b" });
  const r: any = await run(c, { replaceDate: true });
  assert.deepEqual(r.replaced.map((g: any) => g.id), ["c"]);
  assert.deepEqual(r.leftAlone.map((g: any) => g.id), ["b"]);
  assert.match(r.leftAlone[0].reason, /delete failed.*boom/);
  assert.deepEqual(r.check, { verified: true });
});

test("replaceDate with guideId: that guide is overwritten and never deleted, the date's other own guides are", async () => {
  const c = fake([row("a", { modificationTime: 9 }), row("b")]);
  const r: any = await run(c, { replaceDate: true, guideId: "b" });
  assert.deepEqual(c.calls, ["list", "push b", "delete a"]);
  assert.deepEqual(r.overwritten, { id: "b", name: "old b" });
});

test("replaceDate: the id Suunto answers with is never deleted", async () => {
  const c = fake([row("a", { modificationTime: 9 }), row("b")]);
  c.pushGuideVerified = async () => ({ data: { id: "b" }, check: { verified: true } });
  const r: any = await run(c, { replaceDate: true });
  assert.deepEqual(c.deleted, [], "a was overwritten, b is the answered id");
  assert.deepEqual(r.replaced, []);
});

test("two replace calls at once run one after the other", async () => {
  const c = fake([row("a")]);
  await Promise.all([run(c, { replaceDate: true }), run(c, { replaceDate: true })]);
  assert.deepEqual(c.calls, ["list", "push a", "list", "push a"]);
});

test("shareText uses the names and details as the watch shows them, with alt only in the text", async () => {
  const long = { name: "Bulgarian Split Squat With Rear Foot Elevated", detail: "2x20kg dumbbells 3x10 each leg slow tempo", sets: 3, restSec: 60, alt: "Reverse Lunge 3x10" };
  const args = { ...PLAN, exercises: [long, PLAN.exercises[0]] };
  const sent = buildStrengthGuideJson(args, "app").steps.flatMap((s: any) => s.fields.filter((f: any) => f.type === "text").map((f: any) => f.value));
  const [name, detail] = sent[1].split("\n"); // step 0 is the prep, step 1 the first set
  assert.ok(name.length < long.name.length && detail.length < long.detail.length, "the case really truncates");
  const r: any = await run(fake(), { exercises: args.exercises });
  assert.ok(r.shareText.includes(name.trimEnd()) && r.shareText.includes(detail.trimEnd()), r.shareText);
  assert.ok(!r.shareText.includes(long.name) && !r.shareText.includes(long.detail), r.shareText);
  assert.match(r.shareText, /Alternative: Reverse Lunge 3x10/);
  assert.ok(r.shareText.startsWith(`PUSH A - ${DATE}\n1. `), r.shareText);
  for (const s of ["Reverse Lunge", "Dumbbell Press"]) {
    assert.ok(!buildStrengthGuideZip(args, "app").includes(s), `${s} is never sent to the watch`);
  }
});

test("shareText: plates and rest only as sent (perExercise sends no set count or rest)", async () => {
  const exercises = [{ name: "Squat", detail: "80kg 3x5", plates: "20+10/side", sets: 3, restSec: 120 }];
  const perSet: any = await run(fake(), { exercises });
  assert.equal(perSet.shareText, `PUSH A - ${DATE}\n1. Squat: 80kg 3x5 (3 sets, rest 120 s)\n   Plates: 20+10/side`);
  const perExercise: any = await run(fake(), { exercises, lapGranularity: "perExercise" });
  assert.equal(perExercise.shareText, `PUSH A - ${DATE}\n1. Squat: 80kg 3x5\n   Plates: 20+10/side`);
});

test("the sent session is recorded; a storage failure never fails the push", async () => {
  const store = memorySentGuideStore();
  const r: any = await run(fake(), {}, store);
  assert.deepEqual(r.localRecord, { saved: true });
  const [g] = (await store.load())!.guides;
  assert.deepEqual([g.id, g.date, g.title, g.sentAt, g.restMode, g.lapGranularity], ["fresh", DATE, "PUSH A", "2026-12-01T06:00:00.000Z", "countdown", "perSet"]);
  assert.deepEqual(g.exercises[0], { name: "Bench Press", detail: "60kg 3x8", sets: 3, restSec: 90, alt: "Dumbbell Press 22kg 3x10" });

  const broken: SentGuideStore = { load: async () => { throw new Error("/x/sent-guides.json is not valid JSON; fix or delete it"); }, save: async () => assert.fail("a damaged file is never overwritten") };
  const bad: any = await run(fake(), {}, broken);
  assert.equal(bad.id, "fresh");
  assert.deepEqual(bad.check, { verified: true });
  assert.equal(bad.localRecord.saved, false);
  assert.match(bad.localRecord.error, /not valid JSON/);
});

test("push_week_plan hands each guide's spec to the push, and a record failure is only a note", async () => {
  const seen: unknown[] = [];
  const r = await planWeek([PLAN], {
    dryRun: false,
    appName: "app",
    validate: () => [],
    push: async (_zip, _title, plan) => {
      seen.push(plan);
      return { data: { id: "g1" }, check: { verified: true }, recordError: "disk full" };
    },
  });
  assert.deepEqual(seen, [PLAN]);
  assert.equal(r.ok, true);
  assert.ok(r.notes.some((n) => /disk full/.test(n)), r.notes.join(" | "));
});

test("resolve_approval hands the approved spec to the push, and a record failure is only a note", async () => {
  const store = memoryApprovalStore();
  const now = new Date("2026-12-01T06:00:00");
  await queueAdjustment({ kind: "adjusted_guide", payload: PLAN }, store, { validate: () => [], now });
  const seen: any[] = [];
  const r = await resolveApproval({ id: "a1", decision: "approve", push: true }, store, {
    demo: false,
    appName: "app",
    validate: () => [],
    now,
    push: async (_zip, _title, plan) => {
      seen.push(plan);
      return { data: { id: "g1" }, check: { verified: true }, recordError: "disk full" };
    },
  });
  assert.deepEqual(seen[0].exercises, PLAN.exercises);
  assert.equal(r.pushed, true);
  assert.ok(r.notes.some((n) => /disk full/.test(n)), r.notes.join(" | "));
});
