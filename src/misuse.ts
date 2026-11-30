// Feedback for calls that succeed but probably do not mean what the caller thinks. Warnings only: such calls were
// always accepted, and 1.x never narrows an input.

// names callers try for a documented parameter
const SYNONYMS: Record<string, string[]> = {
  start: ["from"], startdate: ["from"], datefrom: ["from"], since: ["from"],
  end: ["to"], enddate: ["to"], dateto: ["to"], until: ["to"],
  count: ["limit"], max: ["limit"], maxresults: ["limit"],
  day: ["date"], id: ["workoutKey", "guideId"], key: ["workoutKey"], workoutid: ["workoutKey"],
};

const plain = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");

function distance(a: string, b: string): number {
  let row = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) next[j] = Math.min(next[j - 1] + 1, row[j] + 1, row[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    row = next;
  }
  return row[b.length];
}

function suggest(name: string, known: string[]): string | undefined {
  const p = plain(name);
  return (
    known.find((k) => plain(k) === p) ??
    (Object.hasOwn(SYNONYMS, p) ? SYNONYMS[p].find((k) => known.includes(k)) : undefined) ??
    (p.length > 3 ? known.find((k) => distance(p, plain(k)) <= 2) : undefined)
  );
}

export function argumentWarnings(schema: { type?: string; properties?: object }, args: Record<string, unknown>): string[] {
  const known = Object.keys(schema.properties ?? {});
  const unknown = Object.keys(args).filter((k) => !known.includes(k));
  if (unknown.length === 0) return [];
  const named = unknown.slice(0, 10).map((k) => {
    const short = k.slice(0, 60);
    const hint = suggest(short, known);
    return `${JSON.stringify(short)}${hint ? ` (did you mean "${hint}"?)` : ""}`;
  });
  const valid = known.length ? `Parameters of this tool: ${known.join(", ")}.` : "This tool takes no parameters.";
  return [`unknown parameter${unknown.length > 1 ? "s" : ""} ${named.join(", ")} ignored. ${valid}`];
}
