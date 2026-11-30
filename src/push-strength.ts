// push_strength_guide: build, push, optionally replace the date's other guides, record what was sent, and return the
// session as text. Deleting is the careful part: only after a verified push, and only guides this app owns whose
// localDate is exactly the one date.
import { guideRows, type SuuntoClient } from "./api.js";
import { buildStrengthGuideZip, strengthSentExercises, type StrengthPlan } from "./guide-zip.js";
import { serialQueue } from "./local-store.js";
import { isValidCalendarDate } from "./schema-validate.js";
import { recordSentGuide, type SentGuideStore } from "./sent-guides.js";

export type GuideClient = Pick<SuuntoClient, "listGuides" | "pushGuideVerified" | "deleteGuide">;

export interface GuideRef {
  id: string | null;
  name: string | null;
}
export interface LeftAlone extends GuideRef {
  reason: string;
}

const ref = (row: any): GuideRef => ({ id: row?.id === undefined || row.id === null ? null : String(row.id), name: typeof row?.name === "string" ? row.name : null });

// `own`: this app's guides dated exactly `date`, newest first. `leftAlone`: guides that may concern the date but are not
// clearly this app's guide of that one day.
export function guidesOfDate(rows: any[], appName: string, date: string): { own: (GuideRef & { id: string })[]; leftAlone: LeftAlone[] } {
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
      else own.push({ row, ref: r as GuideRef & { id: string } });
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
    const { own, leftAlone } = guidesOfDate(rows, deps.appName, plan.date);
    const target: string | undefined = args.guideId ?? own[0]?.id;
    const { data, check, result } = await push(target); // throws when the push failed: nothing has been deleted
    const keep = new Set([target, data?.id].filter((x) => x !== undefined && x !== null).map(String));
    const replaced: GuideRef[] = [];
    for (const g of own.filter((o) => !keep.has(o.id))) {
      if (!check.verified) {
        leftAlone.push({ ...g, reason: "not deleted: the new push was not verified" });
        continue;
      }
      try {
        await deps.client.deleteGuide(g.id);
        replaced.push(g);
      } catch (err: any) {
        leftAlone.push({ ...g, reason: `delete failed: ${err?.message ?? err}` });
      }
    }
    const overwritten = target === undefined ? null : { id: target, name: ref(rows.find((r) => String(r?.id) === target)).name };
    // a guide named by guideId was overwritten on request, so it is not "left alone"
    return { ...result, overwritten, replaced, leftAlone: leftAlone.filter((g) => g.id === null || g.id !== target) };
  });
}
