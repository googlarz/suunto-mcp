// What push_strength_guide, push_week_plan and resolve_approval sent to the watch, kept in ~/.suunto-mcp/sent-guides.json
// (SUUNTO_SENT_GUIDES_PATH). Suunto's guide list returns no exercises, so this is how list_guides shows them and how
// compare_workout_to_plan / draft_session_log find the plan without being given it. Append-only: one entry per push.
// Same local-state conventions as the other files (local-store.ts): version 1, strict parser, atomic write, 0600/0700, a
// damaged / foreign / newer file is refused and left untouched; demo mode keeps it in memory.
import { homedir } from "node:os";
import { join } from "node:path";
import { guideRows } from "./api.js";
import { compareWorkout, norm, type Comparison, type ExerciseResult, type PlanItem } from "./compare.js";
import { strengthSentExercises, type SentExercise, type StrengthPlan } from "./guide-zip.js";
import type { shapeLaps } from "./laps.js";
import { fileDocStore, memoryDocStore, serialQueue, type DocStore } from "./local-store.js";
import { isValidCalendarDate } from "./schema-validate.js";

export interface SentGuide {
  id: string | null; // Suunto's guide id; null when the push answered with none
  date: string;
  title: string;
  sentAt: string;
  restMode: "countdown" | "stopwatch";
  lapGranularity: "perSet" | "perExercise";
  exercises: SentExercise[];
}
export interface SentGuidesFile {
  guides: SentGuide[];
}
export type SentGuideStore = DocStore<SentGuidesFile>;

export const sentGuidesPath = (): string => process.env.SUUNTO_SENT_GUIDES_PATH ?? join(homedir(), ".suunto-mcp", "sent-guides.json");

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
function check(ok: boolean, message: string): void {
  if (!ok) throw new Error(message);
}
function onlyKeys(o: Record<string, unknown>, allowed: string[], at: string): void {
  const extra = Object.keys(o).find((k) => !allowed.includes(k));
  check(extra === undefined, `${at}${extra} is not a known field (allowed here: ${allowed.join(", ")})`);
}
const isString = (v: unknown) => typeof v === "string";
const optionalString = (v: unknown) => v === undefined || isString(v);

function parseExercise(v: unknown, at: string): SentExercise {
  check(isObject(v), `${at} must be an object`);
  const e = v as Record<string, unknown>;
  onlyKeys(e, ["name", "fullName", "detail", "plates", "sets", "restSec", "alt"], `${at}.`);
  for (const k of ["name", "detail"]) check(isString(e[k]), `${at}.${k} must be a string`);
  for (const k of ["fullName", "plates", "alt"]) check(optionalString(e[k]), `${at}.${k} must be a string`);
  check(Number.isInteger(e.sets), `${at}.sets must be an integer`);
  check(e.restSec === undefined || Number.isInteger(e.restSec), `${at}.restSec must be an integer`);
  return e as unknown as SentExercise;
}

function parseGuide(v: unknown, i: number): SentGuide {
  const at = `guides[${i}]`;
  check(isObject(v), `${at} must be an object`);
  const g = v as Record<string, unknown>;
  onlyKeys(g, ["id", "date", "title", "sentAt", "restMode", "lapGranularity", "exercises"], `${at}.`);
  check(g.id === null || isString(g.id), `${at}.id must be a string or null`);
  check(isString(g.date) && isValidCalendarDate(g.date as string), `${at}.date must be a calendar date YYYY-MM-DD`);
  check(isString(g.title), `${at}.title must be a string`);
  check(isString(g.sentAt) && !Number.isNaN(Date.parse(g.sentAt as string)), `${at}.sentAt must be an ISO 8601 date-time`);
  check(g.restMode === "countdown" || g.restMode === "stopwatch", `${at}.restMode must be countdown or stopwatch`);
  check(g.lapGranularity === "perSet" || g.lapGranularity === "perExercise", `${at}.lapGranularity must be perSet or perExercise`);
  check(Array.isArray(g.exercises), `${at}.exercises must be an array`);
  (g.exercises as unknown[]).forEach((e, j) => parseExercise(e, `${at}.exercises[${j}]`));
  return g as unknown as SentGuide;
}

export function parseSentGuides(raw: Record<string, unknown>): SentGuidesFile {
  onlyKeys(raw, ["version", "guides"], "");
  check(Array.isArray(raw.guides), "guides must be an array");
  return { guides: (raw.guides as unknown[]).map(parseGuide) };
}

export const memorySentGuideStore = (): SentGuideStore => memoryDocStore<SentGuidesFile>();
export const fileSentGuideStore = (path = sentGuidesPath()): SentGuideStore => fileDocStore(path, "sent guides", parseSentGuides);

const writers = serialQueue();

export type RecordResult = { saved: true } | { saved: false; error: string };

// Never throws: the guide is already at Suunto, so a failure here must not read as a failed push.
export function recordSentGuide(store: SentGuideStore, plan: StrengthPlan, id: unknown, now = new Date()): Promise<RecordResult> {
  return writers(async (): Promise<RecordResult> => {
    try {
      const file = (await store.load()) ?? { guides: [] };
      const entry: SentGuide = {
        id: id === undefined || id === null ? null : String(id),
        date: plan.date,
        title: plan.title,
        sentAt: now.toISOString(),
        restMode: plan.restMode ?? "countdown",
        lapGranularity: plan.lapGranularity ?? "perSet",
        exercises: strengthSentExercises(plan),
      };
      await store.save({ guides: [...file.guides, entry] });
      return { saved: true };
    } catch (err: any) {
      return { saved: false, error: String(err?.message ?? err) };
    }
  });
}

const latest = (guides: SentGuide[]): SentGuide | undefined => guides.reduce<SentGuide | undefined>((a, g) => (!a || Date.parse(g.sentAt) >= Date.parse(a.sentAt) ? g : a), undefined);

// Clock difference allowed between this machine and Suunto's modificationTime (as in pushGuideVerified).
const CLOCK_SKEW_MS = 5 * 60_000;

// The descriptions this server gives its other guides (guide.json, then manifest.json): the row now holds one of those.
const OTHER_KIND = /^(Interval session$|\d+ exercises?$|Interval plan for |Gym Coach plan for )/;

// Whether a listed row was renamed, moved to another day or modified after the recorded send, so is no longer what was
// recorded. A row without modificationTime passes: callers that delete require one themselves.
function changedSince(row: any, g: SentGuide): boolean {
  if (typeof row.name === "string" && row.name !== g.title) return true;
  if (typeof row.localDate === "string" && row.localDate !== g.date) return true;
  if (typeof row.description === "string" && OTHER_KIND.test(row.description)) return true;
  return typeof row.modificationTime === "number" && row.modificationTime > Date.parse(g.sentAt) + CLOCK_SKEW_MS;
}

// Why a listed guide is not clearly the strength guide this server sent for `date` (so replaceDate must not touch it);
// null when it is.
export function strengthRecordProblem(file: SentGuidesFile | null, row: any, date: string): string | null {
  const g = latest((file?.guides ?? []).filter((x) => x.id === String(row.id)));
  if (!g) return "not recorded by this server as a strength guide (a run, interval or workout guide, or sent from elsewhere)";
  if (g.date !== date) return `last recorded for another date (${g.date})`;
  if (typeof row.modificationTime !== "number") return "the list gives no modification time, so it cannot be checked against the record";
  return changedSince(row, g) ? "changed since this server recorded sending it" : null;
}

// Adds sentExercises and sentAt to the listed guides this server has sent, unless the row changed since.
export async function annotateGuideList(list: any, store: SentGuideStore): Promise<any> {
  let file: SentGuidesFile | null;
  try {
    file = await store.load();
  } catch (err: any) {
    return isObject(list) ? { ...list, sentExercisesError: String(err?.message ?? err) } : list;
  }
  if (!file) return list;
  for (const row of guideRows(list)) {
    if (row?.id === undefined || row.id === null) continue;
    const g = latest(file.guides.filter((x) => x.id === String(row.id)));
    if (!g || changedSince(row, g)) continue;
    row.sentExercises = g.exercises;
    row.sentAt = g.sentAt;
  }
  return list;
}

export type ComparisonWithStored = Comparison & { storedPlan?: { used: boolean; sentAt: string | null; note: string } };

// compare.ts's tolerance between a planned rest and the one on the watch.
const REST_TOL_S = 2;

// Whether the laps could come from this sent version. The watch runs a guide's steps in order, so the session's
// exercise i is the version's exercise i, with the same name, text, set count and rest, and a completed session has them all.
function fits(cmp: Comparison, g: SentGuide): boolean {
  const perSet = cmp.format === "strength-perSet";
  if (perSet && g.lapGranularity !== "perSet") return false;
  if (cmp.restMode !== null && cmp.restMode !== g.restMode) return false;
  const done = cmp.exercises;
  if (cmp.complete ? done.length !== g.exercises.length : done.length > g.exercises.length) return false;
  return done.every((x: ExerciseResult, i) => {
    const e = g.exercises[i];
    const full = norm(e.fullName ?? e.name);
    // with no set recorded the name comes from the prep screen, which may cut it differently
    const named = norm(x.name) === norm(e.name) || norm(x.name) === full || (x.sets.length === 0 && full.startsWith(norm(x.name)));
    if (!named || (x.detail !== null && norm(x.detail) !== norm(e.detail))) return false;
    if (!perSet) return g.lapGranularity === "perExercise" || e.sets === 1; // no set or rest laps to disagree with
    // The labels give the set count once a rest was recorded, or once the session moved past the exercise (then it is 1).
    if ((x.rests.length > 0 || i < done.length - 1 || cmp.complete) && x.planned.sets !== null && x.planned.sets !== e.sets) return false;
    return x.planned.restS === null || (e.restSec !== undefined && Math.abs(e.restSec - x.planned.restS) <= REST_TOL_S);
  });
}

const planOf = (g: SentGuide) => g.exercises.map((e) => ({ name: e.fullName ?? e.name, sets: e.sets, ...(e.restSec === undefined ? {} : { restSec: e.restSec }) }));

// compareWorkout with the plan argument when there is one. Without it, the newest version this server sent for that
// guide and day before the workout started that fits the lap labels; otherwise the labels alone, with the reason.
export async function compareWithStored(laps: ReturnType<typeof shapeLaps>, date: string, plan: PlanItem[] | undefined, store: SentGuideStore): Promise<ComparisonWithStored> {
  if (plan) return compareWorkout(laps, plan);
  const base = compareWorkout(laps);
  const unused = (note: string) => ({ ...base, storedPlan: { used: false, sentAt: null, note: `Stored plan not used: ${note}` } });
  if (base.status !== "ok" || base.format === "workout") return unused("the laps are not those of a strength guide session.");
  const guide = laps.guide;
  if (!guide) return unused("the workout does not say which guide ran.");
  let file: SentGuidesFile | null;
  try {
    file = await store.load();
  } catch (err: any) {
    return unused(String(err?.message ?? err));
  }
  const ofDay = (file?.guides ?? []).filter((g) => g.date === date);
  const byId = ofDay.filter((g) => g.id === String(guide.id));
  const matches = byId.length ? byId : ofDay.filter((g) => typeof guide.name === "string" && norm(g.title) === norm(guide.name));
  if (matches.length === 0) return unused(`no stored plan for this guide on ${date || "this day"} (only strength guides sent by this server are recorded).`);
  const start = laps.startTime;
  if (start === null) return unused("the workout has no start time to check it against.");
  const before = matches.filter((g) => Date.parse(g.sentAt) <= start).sort((a, b) => Date.parse(b.sentAt) - Date.parse(a.sentAt));
  if (before.length === 0) return unused("it was sent after the workout started, so it may not be what ran.");
  const fitting = before.filter((g) => fits(base, g));
  const sent = fitting[0];
  if (!sent) return unused("what was sent before the workout does not match the lap labels (exercises, order, sets or rest differ in every version).");
  if (new Set(fitting.map((g) => JSON.stringify(planOf(g)))).size > 1) return unused("more than one version sent before the workout fits these laps and they differ, so which one ran cannot be told.");
  return { ...compareWorkout(laps, planOf(sent)), storedPlan: { used: true, sentAt: sent.sentAt, note: "No plan was given: checked against the version this server sent that fits the lap labels." } };
}
