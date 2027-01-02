// week-state (the artifact's 92 KB single source of truth) -> the small payload this app serves.
//
// The contract this reduces FROM is written down in CONTRACT.md, measured across three real
// artifacts. The short version, because it is the thing that breaks:
//
//   ALWAYS PRESENT: meta.weekLabel/weekStart/weekEnd, days[].date, days[].dow,
//                   days[].sessions[].kind/title/status.
//   EVERYTHING ELSE IS OPTIONAL, including `at`, `place` and `leaveBy`.
//
// `leaveBy` is the field this whole app is built around and it reads 13/20, 0/17 and 4/20 across
// the three artifacts. A renderer that assumes it exists is wrong on the first rest day. Absent
// fields are DROPPED here rather than emitted as null or "", so the app renders them as absent
// rather than as an empty row.

export const PAYLOAD_VERSION = 1;

// The fields the app is allowed to see. Anything not on this list never leaves the artifact --
// this is the allowlist, so a new field appearing upstream cannot silently start being published.
//
// `note` IS DELIBERATELY ABSENT and must stay absent. It fails on two independent grounds:
//   1. It carries RAW MARKUP. Two of the live week's six notes contain literal <b> tags, and this
//      app renders every field with textContent -- so they would arrive on screen as visible
//      angle brackets. CONTRACT.md refuses `spec` for exactly this reason; `note` is the same
//      field class and was missed when that list was written.
//   2. It is where the CORRECTIONS live -- "what was actually announced was 7:00/km", "recorded
//      as declined, not unavailable". This app shows the latest state of the plan and never the
//      history of how it got there.
// The `skipped_by_design` status word already says what the one genuinely useful note said.
export const SESSION_FIELDS = [
  "kind", "title", "status", "at", "until", "leaveBy",
  "place", "travel", "intention", "oneRule", "bring", "numbers", "sport",
];

// 🔴 THE ALLOWLIST REACHES INSIDE `numbers` TOO (issue 76): `pick` does not recurse. Both are text.
export const NUMBER_FIELDS = ["v", "l"];

// `sport` picks a MARK, and the mark set is closed -- calvin.sg ships a running figure and a
// cyclist and nothing else. An unrecognised value is therefore a missing icon, not a broken week,
// so it is DROPPED rather than refused: the session still renders, just without its mark.
const SPORTS = new Set(["run", "ride"]);

// The day, beyond its date. `tag` is the day's one-word character ("Banked", "Quality", "Long
// run") and `bed` is the night that closes it. Both are already emitted upstream and were being
// thrown away here.
export const DAY_FIELDS = ["dow", "tag", "bed"];

// 🔴 THE ALLOWLIST HAS TO REACH INSIDE `bed`, because `pick` DOES NOT RECURSE. Naming "bed" in
// DAY_FIELDS alone copies the whole object -- every key the artifact ever adds to it, published by
// accident, which is the one thing these lists exist to prevent.
export const BED_FIELDS = ["plan", "kind", "text"];

// From meta: what the app actually renders or reasons about, and nothing else.
// weekStart/weekEnd are here beyond the plan's list because they are what lets the app say
// "this plan does not cover today" instead of quietly showing nothing.
export const META_FIELDS = [
  "weekLabel", "weekStart", "weekEnd", "plannedKm", "ceilingKm", "priorWeekKm",
  "lastUpdated", "signals", "goals", "giveWay",
];

// `signals` is the week's Garmin lines -- sleep, heart rate variability, Garmin's own guess -- as
// `[{l, v}]`, copied by the wiki's weekly-training-plan skill from `scripts/garmin.py week --json`.
// 🔴 THE SAME ONE-LEVEL-DOWN ALLOWLIST AS `bed`, and for the same reason: `pick` does not recurse,
// so naming "signals" in META_FIELDS alone would publish every key the skill ever adds to an entry.
// An entry with no line is dropped, and the list is capped: three lines is the shape today, and a
// phone screen is not where a fifth one should appear unannounced.
export const SIGNAL_FIELDS = ["l", "v"];
export const SIGNALS_MAX = 4;

// `goals` is what this week does for his races, and `giveWay` is the order in which sessions go when
// the week gets full. Both are objects, so each level has its own list, as `bed` and `signals` do.
export const GOAL_FIELDS = ["status", "why", "next"];
export const GOAL_NEXT_FIELDS = ["what", "by", "race", "raceDate"];
export const GOAL_STATUSES = ["on track", "at risk", "out of reach"];
export const GIVE_WAY_FIELDS = ["order", "last", "never"];
export const GIVE_WAY_ENTRY_FIELDS = ["what", "date"];

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

class ContractError extends Error {}
export { ContractError };

function pick(source, fields) {
  const out = {};
  for (const f of fields) {
    const v = source[f];
    // Drop null/undefined/"" and empty arrays. Present-but-empty is indistinguishable from
    // absent to a reader, and carrying it costs bytes and invites `bring: []` rendering a
    // heading with nothing under it.
    if (v === null || v === undefined) continue;
    if (typeof v === "string" && v.trim() === "") continue;
    if (Array.isArray(v) && v.length === 0) continue;
    out[f] = v;
  }
  return out;
}

const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const isText = (v) => typeof v === "string" && v.trim() !== "";
const isDate = (v) => typeof v === "string" && ISO_DATE.test(v);

/** Keep the fields of `o` that pass their own check, or null when nothing is left. */
function pickChecked(o, fields, check) {
  if (!isObject(o)) return null;
  const out = pick(o, fields);
  for (const f of Object.keys(out)) if (!check[f](out[f])) delete out[f];
  return Object.keys(out).length > 0 ? out : null;
}

function reduceGoals(goals) {
  const out = pickChecked(goals, GOAL_FIELDS, {
    status: (v) => GOAL_STATUSES.includes(v), why: isText, next: isObject,
  });
  if (!out) return null;
  if (out.next) {
    out.next = pickChecked(out.next, GOAL_NEXT_FIELDS, { what: isText, by: isDate, race: isText, raceDate: isDate });
    // A date with nothing due on it says nothing.
    if (!out.next?.what) delete out.next;
  }
  return Object.keys(out).length > 0 ? out : null;
}

function reduceGiveWay(giveWay) {
  const entry = (e) => {
    const out = pickChecked(e, GIVE_WAY_ENTRY_FIELDS, { what: isText, date: isDate });
    return out?.what ? out : null;
  };
  const out = pickChecked(giveWay, GIVE_WAY_FIELDS, { order: Array.isArray, last: isObject, never: Array.isArray });
  if (!out) return null;
  if (out.order) out.order = out.order.map(entry).filter(Boolean);
  if (out.last) out.last = entry(out.last);
  if (out.never) out.never = out.never.filter(isText);
  for (const f of GIVE_WAY_FIELDS) if (!out[f] || out[f].length === 0) delete out[f];
  return Object.keys(out).length > 0 ? out : null;
}

/**
 * @param {object} ws parsed #week-state
 * @param {{generatedAt: string}} opts ISO-8601 WITH offset -- the app does age arithmetic on it
 */
export function reduceWeekState(ws, { generatedAt }) {
  if (!ws || typeof ws !== "object") throw new ContractError("week-state is not an object");
  if (!ws.meta || typeof ws.meta !== "object") throw new ContractError("week-state has no meta");
  if (!Array.isArray(ws.days)) throw new ContractError("week-state has no days array");

  const meta = pick(ws.meta, META_FIELDS);
  for (const required of ["weekLabel", "weekStart", "weekEnd"]) {
    if (!meta[required]) throw new ContractError(`meta.${required} is missing`);
  }
  for (const d of ["weekStart", "weekEnd"]) {
    if (!ISO_DATE.test(meta[d])) throw new ContractError(`meta.${d} is not YYYY-MM-DD: ${meta[d]}`);
  }
  if (meta.signals !== undefined) {
    const signals = [];
    for (const entry of Array.isArray(meta.signals) ? meta.signals : []) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
      const s = pick(entry, SIGNAL_FIELDS);
      // Strings only: the app prints both with textContent, and a number or an object here is a
      // shape nobody agreed, not a line to show.
      for (const f of SIGNAL_FIELDS) if (typeof s[f] !== "string") delete s[f];
      if (s.v) signals.push(s);
    }
    if (signals.length > 0) meta.signals = signals.slice(0, SIGNALS_MAX);
    else delete meta.signals;
  }

  for (const [field, reduce] of [["goals", reduceGoals], ["giveWay", reduceGiveWay]]) {
    if (meta[field] === undefined) continue;
    const value = reduce(meta[field]);
    if (value) meta[field] = value;
    else delete meta[field];
  }

  const days = [];
  for (const day of ws.days) {
    if (!day || typeof day !== "object") throw new ContractError("a day is not an object");
    if (!ISO_DATE.test(day.date ?? "")) throw new ContractError(`day.date is not YYYY-MM-DD: ${day.date}`);
    const sessions = [];
    for (const s of day.sessions ?? []) {
      if (typeof s?.kind !== "string" || typeof s?.title !== "string" || typeof s?.status !== "string") {
        throw new ContractError(`session on ${day.date} is missing kind/title/status`);
      }
      const session = pick(s, SESSION_FIELDS);
      if (session.sport !== undefined && !SPORTS.has(session.sport)) delete session.sport;
      if (session.numbers !== undefined) {
        const numbers = (Array.isArray(session.numbers) ? session.numbers : [])
          .map((n) => pickChecked(n, NUMBER_FIELDS, { v: isText, l: isText }))
          .filter((n) => n?.v);
        if (numbers.length > 0) session.numbers = numbers;
        else delete session.numbers;
      }
      if (session.bring !== undefined) {
        const bring = (Array.isArray(session.bring) ? session.bring : []).filter(isText);
        if (bring.length > 0) session.bring = bring;
        else delete session.bring;
      }
      sessions.push(session);
    }

    const rest = pick(day, DAY_FIELDS);
    // The nested allowlist. An empty result is DROPPED rather than emitted as `bed: {}` -- the
    // same rule `pick` applies one level up, for the same reason: a reader cannot tell an empty
    // object from an absent one, and carrying it invites rendering a heading with nothing under it.
    if (rest.bed !== undefined) {
      const bed = rest.bed && typeof rest.bed === "object" && !Array.isArray(rest.bed)
        ? pick(rest.bed, BED_FIELDS)
        : {};
      if (Object.keys(bed).length > 0) rest.bed = bed;
      else delete rest.bed;
    }

    // `dow` is always present in both artifacts, but deriving it here would be inventing a fact
    // the source states -- so carry it, and fall back only if it is genuinely absent. The default
    // is written BEFORE the spread so a stated `dow` always wins.
    days.push({ date: day.date, dow: "", ...rest, sessions });
  }

  return { v: PAYLOAD_VERSION, generatedAt, meta, days };
}
