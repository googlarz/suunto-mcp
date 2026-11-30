// list_workouts' own logic: what a `from` / `to` pair means, and what a listed item holds.
import { dayFetchBounds, workoutDate } from "./api.js";
import { isValidCalendarDate } from "./schema-validate.js";
import { sportName } from "./sports.js";

// A date-only end means that whole day in each workout's own local date: the query is widened to cover every UTC offset
// and `keep` then drops the neighbouring days. A full timestamp is passed to Suunto as it is.
export function workoutWindow(from?: string, to?: string) {
  const day = (v?: string) => (v && isValidCalendarDate(v) ? v : undefined);
  const [fromDay, toDay] = [day(from), day(to)];
  const since = fromDay ? dayFetchBounds(fromDay, fromDay).from : from ? Date.parse(from) : undefined;
  const until = toDay ? dayFetchBounds(toDay, toDay).to : to ? Date.parse(to) : undefined;
  const keep =
    fromDay || toDay
      ? (w: any) => {
          const date = workoutDate(w);
          return date !== "" && (!fromDay || date >= fromDay) && (!toDay || date <= toDay);
        }
      : undefined;
  const reversed = fromDay && toDay ? fromDay > toDay : since !== undefined && until !== undefined && since > until;
  return { since, until, keep, reversed };
}

// "2026-11-30T23:30:00+01:00" in the workout's own offset; undefined when Suunto gave no start time or offset.
function localStartTime(w: any): string | undefined {
  const [start, offset] = [w?.startTime, w?.timeOffsetInMinutes];
  if (typeof start !== "number" || typeof offset !== "number") return undefined;
  const local = new Date(start + offset * 60_000);
  if (Number.isNaN(local.getTime())) return undefined;
  const abs = Math.abs(offset);
  const two = (n: number) => String(n).padStart(2, "0");
  return `${local.toISOString().slice(0, 19)}${offset < 0 ? "-" : "+"}${two(Math.floor(abs / 60))}:${two(abs % 60)}`;
}

const COMPACT = ["workoutKey", "activityId", "sport", "startTime", "localStartTime", "totalTime", "totalDistance", "totalAscent", "totalDescent", "energyConsumption", "hrdata", "tss"];

const pick = (o: any, keys: string[]) => Object.fromEntries(keys.filter((k) => o?.[k] !== undefined).map((k) => [k, o[k]]));

function shapeItem(w: any, compact: boolean) {
  const sport = sportName(w?.activityId);
  const local = localStartTime(w);
  const item = { ...(sport ? { sport } : {}), ...(local ? { localStartTime: local } : {}), ...w };
  if (!compact) return item;
  const short: any = pick(item, COMPACT);
  if (short.hrdata) short.hrdata = pick(short.hrdata, ["avg", "workoutMaxHR"]);
  return short;
}

export function shapeWorkoutList(response: { payload: any[]; metadata?: any }, compact = false) {
  return { ...response, payload: response.payload.map((w) => shapeItem(w, compact)) };
}
