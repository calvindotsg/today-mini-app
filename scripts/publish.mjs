#!/usr/bin/env node
// Publish a week to the edge.
//
//   node scripts/publish.mjs <week.html|week-state.json> [--put] [--no-notify]
//
// The input is the weekly training artifact's HTML, saved to disk. It CANNOT be fetched by a
// script: the artifact is a private Claude-account resource, so a cron on this Mac has no way to
// read it. A Claude Code session saves the file and runs this -- which is why the app treats
// "when was this published" as a first-class fact and says so on screen rather than assuming
// freshness.
//
// THE COMMENT TRAP. The artifact's own header comment names `id="week-state"` while explaining
// the format, so a regex for that id finds the DOCUMENTATION before the data and parses prose as
// JSON. Comments are stripped first. This has bitten this template before.

import { readFileSync, writeFileSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { execFileSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { reduceWeekState, ContractError } from "../src/reduce.js";
import { buildView } from "../src/view.js";
import { buildEnvelope } from "../src/notify.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const KV_KEY = "week:current";
const WRANGLER = "wrangler@4.127.1"; // pinned. Bumping it is a decision: the runtime it bundles must support compatibility_date
const SIZE_BUDGET = 24 * 1024;       // fail-closed ceiling, see README "Payload size"

// ── THE NOTIFICATION, WHICH THIS SCRIPT DOES NOT SEND ───────────────────────────────────────
//
// A published week that nobody is told about is a week he finds by opening the app on the off
// chance. So every run writes a summary envelope to dist/envelope.json (see THE ENVELOPE below),
// and the announcement is built from that file -- but it is sent ELSEWHERE, never from here:
//
//   publish.mjs -> dist/envelope.json -> the caller commits it to the private wiki as
//   `announce/<stem>.json` on main -> the wiki's week-notify Action (`tools/week_notify.py`)
//   sends it from the Weekly cards bot.
//
// This script holds no bot token and never contacts Telegram, directly or through another
// machine. It used to pipe the envelope over ssh to the Hermes box, which sent the message; that
// leg went with the box. `--no-notify` is still ACCEPTED, because the wiki's routine passes
// it, and it is a no-op: there is nothing left here to skip.
//
// ── THE ARCHIVE ──────────────────────────────────────────────────────────────────────────────
//
// 🔴 dist/payload.json IS NOT A BACKUP, and on 2026-09-02 it was the only copy of a real week.
// A mutation-testing pass published a fixture over the live week in KV; the recovery came from
// dist/payload.json — and then the very next `npm test` OVERWROTE it, because the publisher
// rewrites that file on every run, --put or not. The artifact that saved the incident destroys
// itself. This writes a durable copy on a REAL publish only.
//
// ⚠️ OUTSIDE THE REPOSITORY, deliberately. `dist/` is gitignored scratch that `rm -rf dist`,
// a fresh clone and every test run are all entitled to erase. A recovery copy has to survive
// exactly those.
//
// ⚠️ AND OVERRIDABLE, because the tests spawn this publisher with a shimmed `npx` that "succeeds"
// — so without the override they would write fixtures into the real archive. Redirect-before-use,
// asserted in test/notify.test.mjs, is the same rule the Hermes TTS suite had to learn after
// writing 132 lines into the production log.
const ARCHIVE_DIR = process.env.TODAY_ARCHIVE_DIR
  || `${homedir()}/.local/state/today-mini-app/published`;

// ⚠️ AND `dist/` IS OVERRIDABLE FOR THE SAME REASON THE ARCHIVE IS. Two test files spawn this
// publisher and `node --test` runs files CONCURRENTLY, so both were writing `dist/payload.json`
// at once — and `dist/payload.json` is the artifact that recovered the live week on 2026-09-02.
// A suite racing over the operator's only recovery copy is the §16 shape exactly: bound the
// blast radius in the environment, then assert every spawn inherits it.
const DIST_DIR = process.env.TODAY_DIST_DIR || `${ROOT}/dist`;
// Printed, not the absolute path, so the default run's output stays the short line the
// routine quotes back — while an overridden run says out loud that it is not writing to dist/.
const DIST_LABEL = process.env.TODAY_DIST_DIR ? DIST_DIR : "dist";
const ARCHIVE_KEEP = 12;   // ~3 months of weekly publishes, plus mid-week reconciles

const args = process.argv.slice(2);
const file = args.find((a) => !a.startsWith("--"));
const put = args.includes("--put");
// `--no-notify` is accepted and ignored: see THE NOTIFICATION above. It is not rejected as an
// unknown flag, because the wiki's routine passes it and a refusal there would be an outage.
// 🔴 WHO PASSES --strict, AND WHY IT IS NOT THE DEFAULT.
//
// `training-week-publish` runs this file at 23:40 every night and is PURE TRANSPORT: it cannot
// rewrite the artifact and it cannot ask. A length refusal there is an outage with no automated
// recovery -- and the precedent is on the record, the 6 Sep freshness stop left a week with no
// announce/ envelope for its whole first day. A stale phone is a worse failure than a wordy one.
//
// So length REFUSES only when a human is present to fix it, and always WARNS. The shape, markup,
// store-reference and acronym gates below refuse on both paths regardless: those are correctness,
// and this one is style.
const strict = args.includes("--strict");
// 🔴 --reconcile <wiki-root>: ARITHMETIC ON COMPLETED ACTIVITIES, AND NOTHING ELSE.
//
// On 2026-09-18 the 23:40 run published Friday's gym class as `planned` eleven hours after the
// wiki had ingested its Strava record (PR 529, filed as issue 530). The routine is pure transport
// by the athlete's 2026-09-02 ruling -- "arithmetic on completed activities is the routine's;
// meaning is not" -- so the repair has to stay on the arithmetic side of that line. This flag does
// exactly one thing: a `planned` session whose time has passed, with a reduced Strava record of the
// same class on the same date in `<wiki-root>/raw/strava/`, is published as `done`. Nothing else on
// the session changes, nothing is ever marked `missed` (a missing record is "not yet ingested"
// until a person says otherwise), and a session with no Strava class -- a race-pack collection, a
// dinner -- is left alone and NAMED in the report, because no instrument can see it.
//
// It also writes the distance Strava recorded: `doneKm` on a run or ride, and `meta.doneKm`, the week's
// run km. That is arithmetic too. Both are written here, after the reducer, and neither is on its
// allowlist, so a week can never state its own.
const reconcileIdx = args.indexOf("--reconcile");
const reconcileRoot = reconcileIdx >= 0 ? args[reconcileIdx + 1] : null;
if (reconcileIdx >= 0 && (!reconcileRoot || reconcileRoot.startsWith("--"))) {
  console.error("usage: --reconcile needs the wiki root, e.g. --reconcile ../hermes-training-wiki");
  process.exit(2);
}
if (!file) {
  console.error("usage: publish.mjs <week.html|week-state.json> [--put] [--no-notify] [--strict] [--reconcile <wiki-root>]");
  process.exit(2);
}

function extractWeekState(raw) {
  if (raw.trimStart().startsWith("{")) return JSON.parse(raw);
  const withoutComments = raw.replace(/<!--[\s\S]*?-->/g, "");
  const m = /<script[^>]*id="week-state"[^>]*>([\s\S]*?)<\/script>/.exec(withoutComments);
  if (!m) throw new ContractError("no #week-state block in that file");
  return JSON.parse(m[1]);
}

// Singapore time, written with its offset so the app's age arithmetic is unambiguous.
function sgtStamp(d = new Date()) {
  const t = new Date(d.getTime() + 8 * 3600_000).toISOString();
  return t.slice(0, 19) + "+08:00";
}

// ── TWO GATES ON THE CONTENT, because the shape being right is not the same as the words being
// publishable, and both rules below were prose in a document the app never reads until now.
//
// A prose requirement lapses silently; a command does not. That is the same argument the artifact
// schema already makes about being validated rather than merely described -- applied to the two
// things this app promises about what reaches the screen.

// 🔴 REFUSAL. Nothing raw crosses into this app. Every field is rendered with textContent, so a
// tag does not execute -- it ARRIVES ON SCREEN AS ANGLE BRACKETS, which is a defect a reader sees
// and a test suite does not. The artifact's own renderer treats several fields as raw HTML
// (CONTRACT.md names them), and `note` was one nobody had noticed until it was nearly published.
// Mechanical and precise, so it can be a refusal rather than a warning.
// ⚠️ NAMED TAGS AND NAMED ENTITIES, not "an angle bracket followed by a letter". The first version
// of this was /<\/?[a-z][^>]*>|&(?:[a-z]+|#\d+);/i and it REFUSED THE WHOLE WEEK on `<TBA>`,
// `<w/ Bryan>` and `R&D;` -- the /i flag makes [a-z] match any letter, so any bracketed word became
// a tag. A refusal has to be precise or it blocks a legitimate plan, and the operator's only
// recourse would be to weaken the gate. `\b` after each name is what keeps `<in the pack>` and
// `<Saturday>` out of it.
const TAGS = "a|abbr|b|br|code|div|em|i|mark|p|q|s|small|span|strong|sub|sup|u";
const ENTITIES = "amp|apos|bull|deg|gt|hellip|larr|lt|mdash|middot|minus|nbsp|ndash|quot|rarr|times";
const MARKUP = new RegExp(`<\\/?(?:${TAGS})\\b[^>]*>|&(?:${ENTITIES}|#\\d+);`, "i");

// 🗣️ THE LANGUAGE GATES LEFT THIS FILE ON 2026-09-13, AND THEY ARE NOT COMING BACK HERE.
// Until that date this publisher carried four of its own -- an acronym refusal with per-entry
// expansions, a wiki-path/forecast-id refusal, a private-vocabulary warning and a revision-language
// warning -- and the weekly-training-plan skill carried a prose checklist saying the same things.
// Two copies drift, and the copy nobody runs drifts first. Calvin ruled: "this new plain language
// guard should be the single source of truth of this guard." That source is
//
//     hermes-training-wiki/tools/plain.py        (`--rules` prints every rule and its origin)
//
// which reads the same artifact this file reads, plus the calendar drafts this file never sees,
// and runs in the wiki's guard workflow on every published/<stem>.json a push adds -- the record
// that reaches this app on merge. So every string that gets here has already been read by it.
// What STAYS here is the app's own shape contract, which nothing else can know: markup (this app
// renders with textContent), field lengths, words per session, and coverage.
//
// ⚠️ Do not re-add a language rule here, however small. Add it to the wiki's ACRONYMS or RULES
// table, where the tests and the CI step are.

/** Every string in the payload, with the path it sits at, so a refusal can name the field. */
function* strings(node, path = "") {
  if (typeof node === "string") { yield [path, node]; return; }
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i++) yield* strings(node[i], `${path}[${i}]`);
    return;
  }
  if (node && typeof node === "object") {
    for (const [k, v] of Object.entries(node)) yield* strings(v, path ? `${path}.${k}` : k);
  }
}

// 🔴 CLEARED BEFORE ANYTHING CAN REFUSE, and this is not tidiness.
//
// Every refusal below exits before `writeFileSync(dist/payload.json)`, so a refused run leaves
// LAST run's payload sitting there -- and the documented ship procedure's next step is
// `cp dist/payload.json published/<new stem>`. That copies a previous week under a fresh stem
// while the operator is reading a refusal. Removing them first turns that into a missing file,
// which fails loudly, instead of a wrong file, which does not fail at all.
for (const stale of ["payload.json", "envelope.json"]) {
  rmSync(`${DIST_DIR}/${stale}`, { force: true });
}

const rawInput = readFileSync(file, "utf8");

// 🔴 THE ONE-CHARACTER BYPASS, NAMED RATHER THAN LEFT TO BE DISCOVERED. `extractWeekState` accepts
// a bare JSON file, and the usage line advertises it. Every prose measurement below is therefore
// UNREACHABLE on that input -- silently, which is the shape of defect this file exists to refuse
// elsewhere. It is not an error (a JSON input is a legitimate way to re-check a reduced payload),
// but it must never look like a clean run of something that did not execute.
const inputIsArtifact = !rawInput.trimStart().startsWith("{");

let payload;
try {
  payload = reduceWeekState(extractWeekState(rawInput), { generatedAt: sgtStamp() });
} catch (e) {
  console.error(`REFUSED: ${e.message}`);
  console.error("The week-state contract is owned by the skill that writes the artifact, not by");
  console.error("this repository. If it has changed, fix src/reduce.js and CONTRACT.md --");
  console.error("do not loosen the check so a half-understood plan gets published.");
  process.exit(1);
}

// ── RECONCILE: past `planned` sessions against the wiki's reduced Strava records ──────────────
//
// The match is the one scripts/reconcile.py in the wiki already makes -- same DATE, same sport
// CLASS -- restated here in a dozen lines rather than imported, because this file runs where that
// script's interpreter may not. What counts as a class is deliberately coarse: run, ride, gym, walk, swim.
// A record's `sport` is Strava's sport_type; a session's class is its `sport` field when present,
// else the first word of its `kind`. Anything that maps to neither is not reconcilable here.
//
// 🔴 RECORD_CLASS AND NOT_TRAINING ARE A COPY of the wiki's one shared list,
// `.claude/skills/weekly-training-plan/scripts/kinds.py` (since 21 Oct 2026), and the wiki's
// `tools/test_reconcile.py` reads this file at the commit the wiki pins and fails on any difference.
// Change that file first, then this one, then the wiki's pin. A treadmill run recorded on the watch
// reaches Strava as `Run` with the trainer flag, so `VirtualRun` is not a run here either: the wiki's
// running week is Run + TrailRun.
//
// 🔴 THE NEWEST STEM PER ID WINS. A re-fetch lands as `<id>--<fetchedAt>.json` beside `<id>.json`;
// globbing both would count one session twice, and a doubled morning reads like a real one.
//
// ⚠️ WHAT THIS NEVER DOES: mark `missed`, touch a session still to come, change the plan's own figures
// or prose, or consume one record for two sessions. A record matches at most one session, the one it
// overlaps longest, and starts within three hours of it; the leftovers are printed, not decided.
const kindWord = (s) => String(s.kind || "").trim().split(/[\s·|,-]+/)[0].toLowerCase();
const RECORD_CLASS = {
  run: new Set(["Run", "TrailRun"]),
  ride: new Set(["Ride", "VirtualRide", "GravelRide", "MountainBikeRide", "EBikeRide"]),
  gym: new Set(["WeightTraining", "Workout", "Crossfit", "HighIntensityIntervalTraining", "Elliptical", "StairStepper", "Rowing"]),
  walk: new Set(["Walk", "Hike"]),
  swim: new Set(["Swim"]),
};
// Session words that are no class name but belong to one, and the sport a word takes outside its class.
// The wiki's KIND_CLASS and KIND_ALSO. Lists, not Sets: the wiki's test reads every `x: new Set` near
// RECORD_CLASS as a class.
const KIND_CLASS = { stairs: "walk", hike: "walk" };
const KIND_ALSO = { stairs: ["StairStepper"] };
const classOfRecord = (sport) => Object.keys(RECORD_CLASS).find((c) => RECORD_CLASS[c].has(sport)) ?? null;
const classOfSession = (s) => {
  const sport = String(s.sport || "").toLowerCase();
  if (Object.hasOwn(RECORD_CLASS, sport)) return sport;
  const w = kindWord(s);
  if (Object.hasOwn(RECORD_CLASS, w)) return w;
  return Object.hasOwn(KIND_CLASS, w) ? KIND_CLASS[w] : null;
};
const alsoTakes = (s, sport) => Object.hasOwn(KIND_ALSO, kindWord(s)) && KIND_ALSO[kindWord(s)].includes(sport);
const naiveSgt = (iso) => new Date(`${iso.slice(0, 19)}+08:00`).getTime();

function loadReducedRecords(root) {
  const dir = resolve(root, "raw", "strava");
  const newest = new Map(); // id -> { stem, path }
  for (const f of readdirSync(dir)) {
    const m = /^(\d{6,})(?:--([^.]+))?\.json$/.exec(f);
    if (!m) continue;
    const prev = newest.get(m[1]);
    if (!prev || (m[2] ?? "") > (prev.stem ?? "")) newest.set(m[1], { stem: m[2] ?? "", path: resolve(dir, f) });
  }
  const out = [];
  for (const [id, { path }] of newest) {
    const r = JSON.parse(readFileSync(path, "utf8"));
    const cls = classOfRecord(r.sport);
    if (!cls || typeof r.start_local !== "string") continue;
    const startMs = naiveSgt(r.start_local);
    out.push({
      id, cls, sport: r.sport, date: r.start_local.slice(0, 10), startMs, used: false,
      endMs: startMs + (r.elapsed_s || r.moving_s || 0) * 1000,
      km: Number.isFinite(r.distance_m) ? r.distance_m / 1000 : 0,
    });
  }
  return out;
}

const oneDecimal = (n) => Math.round(n * 10) / 10;

// A session can be several recordings. The wiki joins them the same way (kinds.py: add_ride_legs,
// add_warmup): ride legs chain while each gap is under an hour, and a run that ends within 15 minutes
// before the session's own run is its warm-up. Without this the app reads a ride short of the wiki.
function extraKm(main, records) {
  const free = records.filter((r) => !r.used && r.cls === main.cls && r.date === main.date);
  let km = 0;
  if (main.cls === "run") {
    const warmUp = free.filter((r) => main.startMs >= r.endMs && main.startMs - r.endMs <= 15 * 60_000)
      .sort((a, b) => b.endMs - a.endMs)[0];
    if (warmUp) { warmUp.used = true; km = warmUp.km; }
    return km;
  }
  let from = main.startMs, to = main.endMs;
  const joins = (r) => !r.used && ((from >= r.endMs && from - r.endMs < 3600_000) || (r.startMs >= to && r.startMs - to < 3600_000));
  for (let leg = free.find(joins); leg; leg = free.find(joins)) {
    leg.used = true;
    km += leg.km;
    from = Math.min(from, leg.startMs);
    to = Math.max(to, leg.endMs);
  }
  return km;
}

function reconcileAgainstRecords(payload, records, nowMs) {
  const MATCH_WINDOW_MS = 3 * 3600_000;
  const past = [], unseen = [];
  for (let di = 0; di < payload.days.length; di++) {
    const day = payload.days[di];
    for (let si = 0; si < day.sessions.length; si++) {
      const s = day.sessions[si];
      if (!s.at || !["planned", "done"].includes(s.status)) continue;
      const endMs = s.until ? naiveSgt(s.until) : naiveSgt(s.at) + 2 * 3600_000;
      if (s.status === "planned" && endMs > nowMs) continue;   // still to come, or under way: not ours
      const v = { s, path: `days[${di}].sessions[${si}]`, date: day.date, title: s.title, cls: classOfSession(s), atMs: naiveSgt(s.at),
        untilMs: s.until ? naiveSgt(s.until) : naiveSgt(s.at) + 90 * 60_000 };
      // A session already `done` is here for its distance, and so that it holds on to its own record.
      if (v.cls) past.push(v);
      else if (s.status === "planned") unseen.push(v);
    }
  }
  // The longest overlap with the session's own window first, and the nearest start on a tie, across the
  // whole week. This is the wiki's rule (kinds.py: pick_record). The nearest start alone gives a run
  // whose warm-up began on time the warm-up's distance.
  const pairs = [];
  for (const v of past) {
    for (const r of records) {
      if ((r.cls !== v.cls && !alsoTakes(v.s, r.sport)) || r.date !== v.date) continue;
      const gap = Math.abs(r.startMs - v.atMs);
      const overlap = Math.max(0, Math.min(r.endMs, v.untilMs) - Math.max(r.startMs, v.atMs));
      if (gap <= MATCH_WINDOW_MS) pairs.push({ v, r, gap, overlap });
    }
  }
  pairs.sort((a, b) => b.overlap - a.overlap || a.gap - b.gap);
  const flipped = [], matched = new Map(); // session entry -> its record
  for (const { v, r } of pairs) {
    if (r.used || matched.has(v)) continue;
    r.used = true;
    matched.set(v, r);
    if (v.s.status === "planned") {
      v.s.status = "done";
      flipped.push({ ...v, id: r.id });
    }
  }
  // After every session has its record, so an extra leg is never one another session owns.
  for (const [v, r] of matched) {
    if (v.cls !== "run" && v.cls !== "ride") continue;
    const km = r.km + extraKm(r, records);
    if (km > 0) v.s.doneKm = oneDecimal(km);
  }
  const { weekStart, weekEnd } = payload.meta;
  payload.meta.doneKm = oneDecimal(records
    .filter((r) => r.cls === "run" && r.date >= weekStart && r.date <= weekEnd)
    .reduce((n, r) => n + r.km, 0));
  const unresolved = past.filter((v) => v.s.status === "planned");
  return { flipped, unresolved, unseen };
}

if (reconcileRoot) {
  let records;
  try {
    records = loadReducedRecords(reconcileRoot);
  } catch (e) {
    console.error(`REFUSED: --reconcile could not read ${reconcileRoot}/raw/strava: ${e.message}`);
    process.exit(1);
  }
  const r = reconcileAgainstRecords(payload, records, Date.now());
  // 🔴 BY ADDRESS ON THE DEFAULT PATH, BY NAME ONLY UNDER --strict. The routine reports this whole
  // stdout into a push notification and redacts exactly one line it was told about; a title printed
  // here would be a name it has no rule for (see "the default path names no session" in the tests).
  const who = (v) => strict ? `${v.path}  ${v.title.slice(0, 48)}` : v.path;
  console.log(`reconcile ${records.length} reduced record(s) read from ${reconcileRoot}/raw/strava`);
  for (const f of r.flipped) console.log(`          done      ${f.date}  ${who(f)}  [${f.id}]`);
  for (const u of r.unresolved) console.log(`          planned   ${u.date}  ${who(u)}  no ${u.cls} record that day: not yet ingested, or not done. A person decides`);
  for (const u of r.unseen) console.log(`          planned   ${u.date}  ${who(u)}  no instrument sees this kind of session`);
  if (!r.flipped.length && !r.unresolved.length && !r.unseen.length) console.log("          nothing past is still planned");
}

const json = JSON.stringify(payload);
const bytes = Buffer.byteLength(json);

// Prove the thing being published actually renders into something, rather than merely parsing.
// A payload that reduces cleanly and then produces `ok:false` is a publish worth refusing.
const probe = buildView(JSON.parse(json), Date.now());
const sessions = payload.days.reduce((n, d) => n + d.sessions.length, 0);

// The kinds of night this week states, printed so a fourth artifact generation renaming "Gate" is
// visible HERE rather than never. `bed.kind` carries no enum on purpose -- it is printed verbatim
// by the app, so an unknown kind renders correctly and only drift is worth reporting.
const bedNights = payload.days.filter((d) => d.bed).length;
const bedKinds = [...new Set(payload.days.map((d) => d.bed?.kind).filter(Boolean))];

console.log(`week      ${payload.meta.weekLabel}  (${payload.meta.weekStart} .. ${payload.meta.weekEnd})`);
console.log(`content   ${payload.days.length} days, ${sessions} sessions`);
console.log(`bedtimes  ${bedNights}/${payload.days.length} nights stated — ${bedKinds.join(", ") || "(no kinds)"}`);
console.log(`size      ${bytes} bytes (ceiling ${SIZE_BUDGET})`);
console.log(`generated ${payload.generatedAt}`);
console.log(`today     ${probe.today} — covered by this plan: ${probe.coversToday ? "yes" : "NO"}`);
console.log(`now       ${probe.now ? probe.now.title : "(nothing ahead in the next three days)"}`);

// ── THE LENGTH COUNTERS ──────────────────────────────────────────────────────────────────────
//
// MEASUREMENT ONLY. Nothing below refuses, warns, or changes an exit code -- it prints numbers.
//
// 🔴 WHY MEASUREMENT SHIPS BEFORE ENFORCEMENT. The `training-week-publish` routine runs this file
// every night at 23:40 and is PURE TRANSPORT: it cannot rewrite the artifact and cannot ask. A
// refusal there is an outage with no automated recovery, and there is precedent -- the 6 Sep
// freshness stop left a week with no announce/ envelope for its whole first day. So the thresholds
// are derived from what these counters report over real weeks, and only then enforced.
//
// WHAT THIS IS FOR. The weekly artifact grew too wordy to read on a phone, and the cause was
// measured rather than guessed: across one week's six published payloads the session count held at
// 13 and no session gained a field, while the fields themselves grew -- the worst single session
// went 151 to 264 words and one `travel` went 136 to 428 characters, in a single day of reconciles.
// Nothing was appended. Each field was rewritten to include the derivation of its own change.
// These counters are what make that visible on the next publish instead of a month later.
const WATCHED = ["oneRule", "intention", "travel", "text"]; // `text` is bed.text -- the leaf key
const words = (s) => (s.trim() ? s.trim().split(/\s+/).length : 0);

const fieldMax = new Map();
for (const [path, s] of strings(payload)) {
  const leaf = path.split(".").pop().replace(/\[\d+\]$/, "");
  if (!WATCHED.includes(leaf)) continue;
  const key = leaf === "text" ? "bed.text" : leaf;
  const prev = fieldMax.get(key);
  if (!prev || s.length > prev.n) fieldMax.set(key, { n: s.length, path });
}

// 🔴 EVERY SESSION CARRIES A NAME-FREE ADDRESS, and that is not a nicety.
//
// `training-week-publish` is told to report this script's FULL stdout, and its own prompt says:
// "Never print the artifact body, any session name, any place ... your final report is summarised
// into a push notification on the athlete's phone." It redacts exactly one line -- the `now` line
// -- because that was the only line naming a session when the prompt was written.
//
// So a counter that prints a session TITLE puts a name somewhere the routine has no rule for, and
// the routine cannot know to redact a line nobody told it about. The title is printed only under
// --strict, where a person is reading and needs it to find the session; the default path prints
// `days[1].sessions[1]`, which is the same address the field lines already use.
const sessionWords = [];
for (let di = 0; di < payload.days.length; di++) {
  const day = payload.days[di];
  for (let si = 0; si < day.sessions.length; si++) {
    const s = day.sessions[si];
    let n = 0;
    for (const [, v] of strings(s)) n += words(v);
    sessionWords.push({ n, title: s.title, date: day.date, path: `days[${di}].sessions[${si}]` });
  }
}
/** How a session is identified in output. A name only where a person is reading it. */
const label = (v) => (strict ? `${v.date} ${v.title.slice(0, 44)}` : `${v.date} ${v.path}`);
sessionWords.sort((a, b) => b.n - a.n);
let payloadWords = 0;
for (const [, s] of strings(payload.days)) payloadWords += words(s);

// ── THE THRESHOLDS ───────────────────────────────────────────────────────────────────────────
//
// CALIBRATED AGAINST THE TWELVE COMMITTED PAYLOADS IN published/, which are immutable, so this
// reproduces. The result that set every number: BOTH weeks' FIRST publish trips nothing, and every
// trip in the corpus was introduced by a mid-week reconcile. The gate cannot block a freshly
// planned week -- only one that has grown -- which is the empirical answer to "a gate that fires
// wrongly gets switched off" rather than an argument for it.
//
// ⚠️ TWO CALIBRATION RULES, BOTH LEARNED BY GETTING THEM WRONG FIRST.
//
// 1. NO THRESHOLD MAY FIRE ON THE SKILL'S OWN GOOD EXAMPLE. week-state.md holds a 224-character
//    `intention` up as the model answer -- the sentence written to replace one the athlete called
//    "too technical" -- so a 200 cap would have refused the documented right answer.
// 2. NO WARNING MAY FIRE ON A CLEAN FIRST PUBLISH. `travel` warned at 140 and `words per session`
//    at 120; measured, those fired on a 156-character travel that is entirely operational
//    ("briefing is 19:15 ... be there by 19:00") and on six of thirteen sessions in a normal week.
//    A warning on half the week every week is noise, and noise is how a gate gets switched off.
//    Raised to 200 and 160, which are above both weeks' first publish and below what a reconcile
//    grows them to.
//
// 🔴 AND THE COVERAGE FLOOR BELOW *DOES* FIRE ON A FIRST PUBLISH -- read this before concluding
// rule 2 was broken. Measured across the twelve committed payloads: all six of the week of 7 Sep
// are CLEAN, and every one of the week of 31 Aug trips one to three times. Those trips are two BFT
// classes and a bike shakedown carrying no `place`, which is the exact defect the shape contract
// was later written to name. Rule 2 forbids a gate that fires on content which is RIGHT -- a
// 156-character travel that is entirely operational. It does not protect content that is wrong
// merely because it shipped. The older week predates the contract; it is evidence FOR the floor.
const LIMITS = {
  oneRule:    { warn: 200, refuse: 320 },
  intention:  { warn: 240, refuse: 320 },
  travel:     { warn: 200, refuse: 240 },
  "bed.text": { warn: 160, refuse: 260 },
};
const SESSION_WORDS = { warn: 160, refuse: 200 };

// 🔴 TWO CANDIDATE CHECKS WERE MEASURED AND DROPPED. Recorded because the next session will think
// of both again.
//
// A clock-negation regex -- /\d{1,2}:\d{2}[^.]{0,40}\bnot\b[^.]{0,15}\d{1,2}:\d{2}/ -- was meant to
// catch "the time changed to 19:20 ... says 7.20pm". Run over the corpus it MISSED that string
// entirely (7.20pm carries no colon) and its only match anywhere was `6:06/km, not 6:00`, which is
// a correct pace instruction. Zero recall on its target, one false positive on a correct week.
//
// Strikethrough in prose is already covered where it counts: `s` and `del` are in MARKUP's tag
// list, so a struck published field is refused today. Rendered prose is not published, and a check
// that has never fired and cannot reach the screen is a subscription with no benefit.

const overLimit = [];
const overWords = [];
let noFloor = null;   // a give-way section that names no protected floor

console.log("");
console.log(`lengths   ${strict ? "STRICT — over the refuse column is a refusal" : "warnings only — pass --strict to refuse"}`);
for (const key of ["oneRule", "intention", "travel", "bed.text"]) {
  const hit = fieldMax.get(key);
  const lim = LIMITS[key];
  const flag = !hit ? "" : hit.n > lim.refuse ? "  OVER" : hit.n > lim.warn ? "  over warn" : "";
  console.log(`          ${key.padEnd(10)} longest ${String(hit ? hit.n : 0).padStart(4)} chars  (warn ${lim.warn}, refuse ${lim.refuse})${hit ? `  ${hit.path}` : "  (absent)"}${flag}`);
}
// Reported on the LONGEST above, but collected across every field: a week with four 300-character
// travels has one number in the summary and four things to fix.
for (const [path, s] of strings(payload)) {
  const leaf = path.split(".").pop().replace(/\[\d+\]$/, "");
  const key = leaf === "text" ? "bed.text" : leaf;
  const lim = LIMITS[key];
  if (!lim || !WATCHED.includes(leaf)) continue;
  if (s.length > lim.warn) overLimit.push({ path, key, n: s.length, lim });
}
for (const s of sessionWords) if (s.n > SESSION_WORDS.warn) overWords.push(s);
const worst = sessionWords[0];
console.log(`          words per session  max ${worst ? worst.n : 0}${worst ? `  ${label(worst)}` : ""}`);
console.log(`          words across all ${payload.days.length} days  ${payloadWords}`);

if (inputIsArtifact) {
  // Rendered prose, counted from the HTML rather than from class names. There is no stable class
  // vocabulary to count against -- two consecutive weeks of this artifact shared only 13 of ~48
  // classes -- so the section boundary is <h2>, which is structure rather than styling.
  const body = rawInput
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<script[\s\S]*?<\/script>/gi, "")
    .replace(/<style[\s\S]*?<\/style>/gi, "");
  // An apostrophe entity collapses a word in two if it becomes a space, so the few that sit
  // INSIDE a word are mapped to a character and everything else to a separator.
  const text = (h) => h
    .replace(/<[^>]+>/g, " ")
    .replace(/&(?:rsquo|lsquo|apos|#8217|#39);/gi, "'")
    .replace(/&[a-z]+;|&#\d+;/gi, " ");
  const totalWords = words(text(body));
  const sections = [];
  const parts = body.split(/<h2[^>]*>/i);
  for (const part of parts.slice(1)) {
    const heading = words(text(part.split(/<\/h2>/i)[0])) ? text(part.split(/<\/h2>/i)[0]).trim().replace(/\s+/g, " ") : "(untitled)";
    sections.push({ heading: heading.slice(0, 38), n: words(text(part)), body: text(part) });
  }
  sections.sort((a, b) => b.n - a.n);
  console.log(`          rendered words on the page  ${totalWords}`);
  for (const s of sections.slice(0, 4)) {
    console.log(`          section ${String(s.n).padStart(4)}  ${s.heading}`);
  }
  // ── THE GIVE-WAY SECTION MUST STATE A FLOOR ────────────────────────────────────────────────
  //
  // 🔴 A LADDER WITH NO FLOOR TELLS THE BOX WHAT TO SACRIFICE AND NEVER SAYS WHERE TO STOP.
  //
  // artifact-shape.md marks "If something has to give" as one of two sections kept "all of it,
  // untouched", because the Hermes box carries the week mid-flight and cannot ask a question.
  // On 2026-09-08 a redraw cut three of its four rungs AND the whole "Never these" floor, and a
  // repo-wide grep found those lines in no .md file at all -- they left the store in one edit.
  //
  // An item COUNT would not have caught it: the section still had six list items, because page
  // content had moved in to replace the rungs. What was missing was the floor, so that is what
  // this checks -- one word, in one named section, and it is the word the athlete needs when a
  // session is going badly and the answer is "not this one".
  const giveWay = sections.find((s) => /\bgives? way\b|has to give|what to drop/i.test(s.heading));
  if (!giveWay) {
    console.log("");
    console.log("warning   no give-way section found by heading. If this week's page names it");
    console.log("          differently, that is fine -- but check the floor is stated somewhere.");
    // ⚠️ "do not cut X" IS NOT A FLOOR AND WAS IN THE FIRST DRAFT OF THIS REGEX. It matched
    // "Do not cut Thursday morning", which is a RUNG -- a thing that may still go, just later.
    // The check then passed the very artifact it was written to refuse. A floor names what is
    // never given up at all, so the vocabulary is the floor's, not the ladder's.
  } else if (!/\bnever\b|\bnot these\b|\bprotected\b|\bnon-negotiable\b/i.test(giveWay.body)) {
    noFloor = giveWay.heading;
  }
} else {
  console.log("          prose counters SKIPPED — this input is JSON, not an artifact");
}

// The list the app draws must say what never goes, for the same reason the page's section must.
const ladder = payload.meta.giveWay;
if (ladder && (ladder.order || ladder.last) && !ladder.never) noFloor = "meta.giveWay";

// ── COVERAGE: THE FLOOR, BECAUSE EVERY OTHER GATE IN THIS FILE IS A CEILING ───────────────────
//
// 🔴 FOUND BY TESTING THE INSTRUCTIONS END TO END, NOT BY REASONING. A fresh session given only
// the rewritten skill produced a page 60% shorter that passed --strict on its FIRST attempt -- and
// had dropped `place` from six of eleven sessions. Short is not the same as good, and until this
// block existed nothing here could tell the two apart. Adding a length budget without adding this
// made omission MORE likely, not less: the budget puts pressure on exactly the fields a session is
// tempted to drop.
//
// WHAT IS REQUIRED, AND WHY ONLY THESE TWO. `place` is where to physically go, and the shape
// contract says it is required on every session "the gym included: naming the venue in a title is
// not a substitute". `oneRule` is the decision taken before the session starts. Both are read at
// 06:15 with no chance to ask. `numbers`, `intention` and `travel` are COUNTED AND NEVER REFUSED --
// a BFT class publishes no load or percentage, so `numbers` at 8/10 is correct, not a defect.
//
// 🔴 THE SCOPE IS A DENYLIST, NOT AN ALLOWLIST, AND THE DIRECTION IS THE WHOLE POINT. A week may
// publish things that are not training -- a body scan, a meeting, a wake time -- and those have no
// place or rule to state. Listing what IS training would mean an unrecognised kind silently escapes
// the floor, which is the failure week-state.md names: "any parser is a bet on next week's design,
// and its failure mode is the bad one -- it does not refuse, it quietly extracts the wrong thing."
// Listing what is NOT training means an unrecognised kind gets CHECKED and fails loudly, and the
// fix is one word in this list.
// The wiki's NO_ACTIVITY list (kinds.py): a session that leaves no Strava record, so no place or rule.
const NOT_TRAINING = ["appointment", "bed", "check", "commitment", "evening", "kit", "meeting", "note", "pickup", "rest",
  "scan", "social", "travel", "wake"];

const training = [];
const exempt = [];
for (let di = 0; di < payload.days.length; di++) {
  for (let si = 0; si < payload.days[di].sessions.length; si++) {
    const s = payload.days[di].sessions[si];
    if (s.status !== "planned") continue;
    const v = { s, date: payload.days[di].date, title: s.title, path: `days[${di}].sessions[${si}]` };
    (NOT_TRAINING.includes(kindWord(s)) ? exempt : training).push(v);
  }
}
const covered = (list, k) => list.filter((v) => v.s[k] && (!Array.isArray(v.s[k]) || v.s[k].length)).length;

const missingCoverage = [];
for (const v of training) {
  const gaps = ["place", "oneRule"].filter((k) => !v.s[k]);
  if (gaps.length) missingCoverage.push({ ...v, gaps });
}

console.log("");
console.log(`coverage  ${training.length} training session(s) still to come${exempt.length ? `, ${exempt.length} exempt by kind` : ""}`);
for (const k of ["place", "oneRule"]) {
  const n = covered(training, k);
  console.log(`          ${k.padEnd(10)} ${String(n).padStart(2)}/${training.length}  REQUIRED${n < training.length ? "  <- gap" : ""}`);
}
for (const k of ["numbers", "intention", "travel"]) {
  console.log(`          ${k.padEnd(10)} ${String(covered(training, k)).padStart(2)}/${training.length}  counted, never refused`);
}

// ⚠️ SPENT SESSIONS SHIP FIELDS THE APP NEVER DRAWS, and this is a warning rather than a refusal
// for one measured reason: it fires on EVERY payload in the corpus including both first publishes,
// so refusing it would break tonight before the skill that writes it has been changed.
const SUPPRESSED = ["oneRule", "intention", "travel", "leaveBy", "numbers", "bring", "until"];
let spentFields = 0;
for (const day of payload.days) {
  for (const s of day.sessions) {
    if (s.status === "planned") continue;
    spentFields += SUPPRESSED.filter((k) => k in s).length;
  }
}
if (spentFields > 0) {
  console.log("");
  console.log(`warning   ${spentFields} field(s) on done/missed/skipped sessions are published and never drawn.`);
  console.log("          The app suppresses everything below the title on a spent session, so these are");
  console.log("          bytes on a mobile connection that nobody can read. Not a refusal.");
}

// ⚠️ ONE BLOCK REPORTS BOTH THE CEILING AND THE FLOOR, deliberately. Refusing on length first
// would send a session away to shorten a page, and only on the next run tell it that a field is
// missing -- two round trips to learn two things that were both true on the first.
if (overLimit.length || overWords.length || missingCoverage.length || noFloor) {
  const bad = overLimit.filter((v) => v.n > v.lim.refuse);
  const badW = overWords.filter((v) => v.n > SESSION_WORDS.refuse);
  const fails = bad.length || badW.length || missingCoverage.length || noFloor;
  const out = strict && fails ? console.error : console.log;
  const verb = strict && fails ? "REFUSED:" : "warning  ";
  out("");
  if (overLimit.length || overWords.length) {
    out(`${verb} ${overLimit.length} field(s) and ${overWords.length} session(s) are longer than this week needs.`);
    for (const v of overLimit) {
      out(`  ${v.path}: ${v.n} chars (warn ${v.lim.warn}, refuse ${v.lim.refuse})`);
    }
    for (const v of overWords) {
      out(`  ${label(v)}: ${v.n} words (warn ${SESSION_WORDS.warn}, refuse ${SESSION_WORDS.refuse})`);
    }
    out("  A field states what is true now. The reason it changed belongs on the plan page,");
    out("  never inside the field -- see reconcile.md section 5 in the wiki.");
  }
  if (missingCoverage.length) {
    out(`${verb} ${missingCoverage.length} training session(s) are missing something the app draws.`);
    for (const v of missingCoverage) {
      out(`  ${label(v)}: no ${v.gaps.join(", no ")}`);
    }
    out("  `place` is where to go and `oneRule` is the decision taken before the session starts;");
    out("  both are read at 06:15 with no chance to ask. A shorter page that drops them is not a");
    out("  better page. If a session genuinely is not training, its kind belongs in the wiki's kinds.py and in NOT_TRAINING.");
  }
  if (noFloor) {
    out(`${verb} "${noFloor}" lists what gives way and never says what does not.`);
    out("  Name the sessions that are protected -- \"Never these\" -- and why. A box triaging a bad");
    out("  day reads this list and has no way to know where to stop cutting. See artifact-shape.md.");
  }
  if (strict && fails) process.exit(1);
  if (!strict && fails) {
    console.log("  Over the refuse column, but --strict was not passed, so this still publishes.");
  }
}

if (bytes > SIZE_BUDGET) {
  console.error(`REFUSED: ${bytes} bytes exceeds the ${SIZE_BUDGET} ceiling.`);
  process.exit(1);
}
if (!probe.ok) {
  console.error(`REFUSED: the reduced payload does not render — ${probe.error}`);
  process.exit(1);
}

const markup = [];
for (const [path, s] of strings(payload)) {
  if (MARKUP.test(s)) markup.push([path, s]);
}

if (markup.length > 0) {
  console.error("");
  console.error(`REFUSED: ${markup.length} published field(s) carry raw markup.`);
  console.error("This app renders every field with textContent, so these would arrive on screen as");
  console.error("visible angle brackets. Drop the field from the allowlist in src/reduce.js, or ask");
  console.error("the artifact for plain text — do not strip the tags here, which only hides it.");
  for (const [path, s] of markup) console.error(`  ${path}: ${s.slice(0, 110)}`);
  process.exit(1);
}
if (!probe.coversToday) {
  // Not a refusal. Publishing next week's plan on Saturday is normal and correct; the app says
  // so on screen. But it is said out loud here so it is never a surprise.
  console.log("note      this plan does not cover today, and the app will say so plainly.");
}

mkdirSync(DIST_DIR, { recursive: true });
writeFileSync(`${DIST_DIR}/payload.json`, json);
console.log(`wrote     ${DIST_LABEL}/payload.json`);

// ── THE ENVELOPE ─────────────────────────────────────────────────────────────────────────────
//
// Built ONCE, before the `--put` gate, and written on EVERY run, flags or not. 🔴 The unattended
// path never passes `--put`: `training-week-publish` reduces, commits the payload to the private
// wiki as `published/<stem>.json`, and a GitHub Action writes the edge store on merge. Before
// 2026-09-02 `buildEnvelope` was unreachable on that path, and a week reached the phone with
// nothing announcing it.
//
// So the routine copies this file to `announce/<same stem>.json` in the wiki, and committing it
// to main is what triggers the wiki's week-notify Action, which reads it VERBATIM and sends it
// from the Weekly cards bot. The envelope is built only here, in node, so its shape has one
// owner (src/notify.js) and the Action never re-derives it from the week.
//
// ⚠️ It is `dist/`, which is gitignored scratch: this app never commits an envelope. The public
// repo must not hold session titles, places or leave-by times — that is the whole reason the
// payload lives in the private wiki. Writing it here is what lets a caller who has somewhere
// private to put it do so.
const envelope = buildEnvelope(payload, Date.now());
writeFileSync(`${DIST_DIR}/envelope.json`, JSON.stringify(envelope));
console.log(`wrote     ${DIST_LABEL}/envelope.json`);

if (!put) {
  console.log("\nnot published — re-run with --put to write it to the edge.");
  process.exit(0);
}

// KV is written through wrangler, NOT through the Worker. There is deliberately no authenticated
// write path on today.calvin.sg: a read-only public surface has no endpoint that changes state.
execFileSync("npx", ["--yes", WRANGLER, "kv", "key", "put", KV_KEY,
  "--path", `${DIST_DIR}/payload.json`, "--binding", "WEEK", "--remote",
  "--config", `${ROOT}/wrangler.jsonc`], { stdio: "inherit", cwd: ROOT });
console.log("published to the edge.");

// AFTER the write succeeded, never before: an archive of something that did not ship is a lie
// about what the edge is serving, and it is the copy someone will restore from.
let archived = null;
try {
  mkdirSync(ARCHIVE_DIR, { recursive: true });
  // Sortable by name, so the prune below needs no stat() and no clock.
  const stamp = payload.generatedAt.replace(/[:+]/g, "-");
  archived = `${ARCHIVE_DIR}/${payload.meta.weekStart}--${stamp}.json`;
  writeFileSync(archived, json);

  const kept = readdirSync(ARCHIVE_DIR).filter((f) => f.endsWith(".json")).sort();
  for (const stale of kept.slice(0, Math.max(0, kept.length - ARCHIVE_KEEP))) {
    rmSync(`${ARCHIVE_DIR}/${stale}`, { force: true });
  }
  console.log(`archived  ${archived}`);
} catch (e) {
  // ⚠️ A WARNING, NEVER A REFUSAL. The week is already at the edge; failing here would report a
  // successful publish as broken. But it is said out loud, because a silent archive failure is
  // indistinguishable from a working one right up until the day it is needed.
  console.error(`warning   could not write the archive copy: ${e.message}`);
  console.error("          The publish itself is fine. Recovery would fall back to KV.");
}

// ── and nothing is sent from here ────────────────────────────────────────────────────────────
//
// Said out loud on every successful --put, so nobody waits for a message this script was never
// going to send, and nobody re-runs it hoping to trigger one.
console.log("notify    Nothing has been sent to Telegram. The wiki's week-notify Action announces");
console.log("          the week when announce/<stem>.json is committed to its main branch.");
