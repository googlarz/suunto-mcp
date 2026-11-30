// push_strength_guide: build, push, optionally replace the date's other guides, record what was sent, and return the
// session as text. Replacing is the careful part: it touches only strength guides this server recorded sending for the
// one date, owned by this app and unchanged, and deletes only once the list shows the new content.
import { envMs, guideRows, sleepMs, type SuuntoClient } from "./api.js";
import { buildStrengthGuideZip, strengthSentExercises, type StrengthPlan } from "./guide-zip.js";
import { serialQueue } from "./local-store.js";
import { isValidCalendarDate } from "./schema-validate.js";
import { recordSentGuide, strengthRecordProblem, type SentGuidesFile, type SentGuideStore } from "./sent-guides.js";

export type GuideClient = Pick<SuuntoClient, "listGuides" | "pushGuideVerified" | "deleteGuide">;

export interface GuideRef {
  id: string | null;
  name: string | null;
}
export interface LeftAlone extends GuideRef {
  reason: string;
}

const ref = (row: any): GuideRef => ({ id: row?.id === undefined || row.id === null ? null : String(row.id), name: typeof row?.name === "string" ? row.name : null });

// `own`: this app's guides dated exactly `date` that `problem` passes, newest first. `leftAlone`: guides that may concern
// the date but may not be replaced.
export function guidesOfDate(rows: any[], appName: string, date: string, problem: (row: any) => string | null): { own: (GuideRef & { id: string })[]; leftAlone: LeftAlone[] } {
  const own: { row: any; ref: GuideRef & { id: string } }[] = [];
  const leftAlone: LeftAlone[] = [];
  for (const row of rows) {
    const localDate: unknown = row?.localDate;
    const mine = row?.owner === appName;
    const leave = (reason: string) => leftAlone.push({ ...ref(row), reason });
    if (localDate === date) {
      const r = ref(row);
      if (!mine) leave("owned by another app, or no owner given");
      else if (r.id === null) leave("the list gives no id");
      else {
        const why = problem(row);
        if (why === null) own.push({ row, ref: r as GuideRef & { id: string } });
        else leave(why);
      }
    } else if (typeof localDate === "string" && isValidCalendarDate(localDate)) {
      continue; // clearly another day
    } else if (localDate === undefined || localDate === null || localDate === "") {
      if (mine) leave("it has no date");
    } else if (mine || JSON.stringify(localDate).includes(date)) {
      leave("its date is not clearly one single day (several days, or an unexpected format)");
    }
  }
  const modified = (x: { row: any }) => (typeof x.row.modificationTime === "number" ? x.row.modificationTime : 0);
  own.sort((a, b) => modified(b) - modified(a));
  return { own: own.map((o) => o.ref), leftAlone };
}

// The session as text to forward: the watch's own (cut) names and details, plus each exercise's alternative.
export function sessionText(plan: StrengthPlan): string {
  const lines = [`${plan.title} - ${plan.date}`];
  const perSet = (plan.lapGranularity ?? "perSet") === "perSet";
  strengthSentExercises(plan).forEach((e, i) => {
    const sets = perSet ? ` (${e.sets} ${e.sets === 1 ? "set" : "sets"}${e.restSec === undefined ? "" : `, rest ${e.restSec} s`})` : "";
    lines.push(`${i + 1}. ${e.name.trimEnd()}: ${e.detail.trimEnd()}${sets}`);
    if (e.plates !== undefined) lines.push(`   Plates: ${e.plates.trimEnd()}`);
    if (e.alt !== undefined) lines.push(`   Alternative: ${e.alt}`);
  });
  return lines.join("\n");
}

export interface PushStrengthDeps {
  client: GuideClient;
  appName: string;
  store: SentGuideStore;
  now?: Date;
}

const rowOf = (rows: any[], id: unknown) => rows.find((r) => String(r?.id) === String(id));

// Whether a list read after the push shows what was just sent. The push's own check accepts any recent modification, so
// a guide changed minutes earlier passes it on a list that lags: an existing guide must also have a later time.
function showsNewContent(after: any[], before: any[], id: string, appName: string, plan: StrengthPlan): boolean {
  const now = rowOf(after, id);
  if (!now || now.owner !== appName || now.localDate !== plan.date || now.name !== plan.title) return false;
  const was = rowOf(before, id);
  return !was || (typeof was.modificationTime === "number" && now.modificationTime > was.modificationTime);
}

// The list once it shows the new guide (it may lag: up to 3 looks), or why nothing may be deleted.
async function listAfterPush(client: GuideClient, before: any[], id: unknown, appName: string, plan: StrengthPlan): Promise<{ rows: any[] } | { why: string }> {
  let why = "the push answered with no guide id to look for";
  if (id === undefined || id === null) return { why };
  for (let look = 0; look < 3; look++) {
    if (look > 0) await sleepMs(envMs("SUUNTO_WRITE_GAP_MS", 2000));
    try {
      const rows = guideRows(await client.listGuides());
      if (showsNewContent(rows, before, String(id), appName, plan)) return { rows };
      why = "the guide list does not show the new content";
    } catch (err: any) {
      why = `the guide list could not be read again: ${err?.message ?? err}`;
    }
  }
  return { why };
}

// One replace at a time, list to last delete: two at once could delete the guide the other had just written.
const replacing = serialQueue();

export async function pushStrengthGuide(args: Record<string, any>, deps: PushStrengthDeps): Promise<Record<string, unknown>> {
  const plan: StrengthPlan = { title: args.title, date: args.date, exercises: args.exercises, restMode: args.restMode, lapGranularity: args.lapGranularity };
  const zip = buildStrengthGuideZip(plan, deps.appName);
  const push = async (guideId: string | undefined) => {
    const { data, check } = await deps.client.pushGuideVerified(zip, plan.title, guideId);
    const localRecord = await recordSentGuide(deps.store, plan, data?.id ?? guideId, deps.now);
    const result = {
      ...data,
      nextStep:
        "It should appear on the watch after your phone's next normal Suunto app sync. If it doesn't, open the Suunto app > your watch > SuuntoPlus Guides and pin it manually.",
      check,
      shareText: sessionText(plan),
      localRecord,
    };
    return { data, check, result };
  };
  if (args.replaceDate !== true) return push(args.guideId).then((p) => p.result);

  return replacing(async () => {
    let rows: any[];
    try {
      rows = guideRows(await deps.client.listGuides());
    } catch (err: any) {
      throw new Error(`Could not read the guide list, so nothing was pushed or deleted: ${err?.message ?? err}`);
    }
    let record: SentGuidesFile | null = null;
    let unreadable: string | null = null;
    try {
      record = await deps.store.load();
    } catch (err: any) {
      unreadable = `the record of sent guides cannot be read: ${err?.message ?? err}`;
    }
    const { own, leftAlone } = guidesOfDate(rows, deps.appName, plan.date, (row) => unreadable ?? strengthRecordProblem(record, row, plan.date));
    const target: string | undefined = args.guideId ?? own[0]?.id;
    const { data, check, result } = await push(target); // throws when the push failed: nothing has been deleted
    const keep = new Set([target, data?.id].filter((x) => x !== undefined && x !== null).map(String));
    const replaced: GuideRef[] = [];
    const others = own.filter((o) => !keep.has(o.id));
    if (others.length > 0) {
      const after = check.verified ? await listAfterPush(deps.client, rows, data?.id ?? target, deps.appName, plan) : { why: "the new push was not verified" };
      for (const g of others) {
        if ("why" in after) {
          leftAlone.push({ ...g, reason: `not deleted: ${after.why}` });
          continue;
        }
        const was = rowOf(rows, g.id);
        const now = rowOf(after.rows, g.id);
        if (!now || ["owner", "localDate", "modificationTime"].some((k) => now[k] !== was[k])) {
          leftAlone.push({ ...g, reason: now ? "not deleted: changed while the new guide was being pushed" : "not deleted: no longer in the guide list" });
          continue;
        }
        try {
          await deps.client.deleteGuide(g.id);
          replaced.push(g);
        } catch (err: any) {
          leftAlone.push({ ...g, reason: `delete failed: ${err?.message ?? err}` });
        }
      }
    }
    const overwritten = target === undefined ? null : { id: target, name: ref(rows.find((r) => String(r?.id) === target)).name };
    // a guide named by guideId was overwritten on request, so it is not "left alone"
    return { ...result, overwritten, replaced, leftAlone: leftAlone.filter((g) => g.id === null || g.id !== target) };
  });
}
