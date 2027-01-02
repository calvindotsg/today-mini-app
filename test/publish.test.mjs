// The publisher's CONTENT gates, exercised by running the publisher.
//
// Two rules this app makes about what reaches the screen used to live only in prose, in a document
// the app never reads -- and a prose requirement lapses silently, which is the exact failure that
// put a week on the edge with no #week-state block at all. They are commands now, and these are
// the tests that keep them commands.
//
// SPAWNED RATHER THAN IMPORTED, because scripts/publish.mjs is a CLI: it reads argv and calls
// process.exit, so importing it would run it. What is asserted is what the operator actually sees
// -- the exit code and the stream the message lands on.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { sandboxEnv } from "./helpers.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PUBLISH = join(ROOT, "scripts", "publish.mjs");
const TMP = mkdtempSync(join(tmpdir(), "publish-test-"));

// 🔴 SET ONCE, FOR THE WHOLE FILE, so a spawn that builds its own env cannot leak.
// Every `spawnSync(..., { env: { ...process.env, ... } })` inherits this, which is the point:
// the first version redirected the archive inside one helper only, and a test that assembled
// its own env promptly wrote two fixture files into the operator's real
// ~/.local/state/today-mini-app/published. Same shape as the incident this whole archive exists
// for — a guard that covered the path everyone remembered and not the one nobody did.
process.env.TODAY_ARCHIVE_DIR = join(TMP, "archive");
// 🔴 AND `dist/` TOO, for a reason the archive redirect does not cover. `node --test` runs test
// FILES concurrently, so this suite and test/notify.test.mjs were both writing the operator's
// real dist/payload.json at the same time — the artifact that recovered the live week on
// 2026-09-02. Two suites racing over the only recovery copy is the same defect as writing to the
// production log, one directory along.
process.env.TODAY_DIST_DIR = join(TMP, "dist");

/** A minimal week that reduces cleanly, so each test changes exactly one thing about it. */
function weekState(overrides = {}) {
  return {
    meta: {
      weekLabel: "Week of 31 August – 6 September 2026",
      weekStart: "2026-08-31", weekEnd: "2026-09-06",
      plannedKm: 44.23, ceilingKm: 48.57,
    },
    days: [{
      date: "2026-08-31", dow: "Monday", tag: "Banked",
      bed: { plan: "23:15", kind: "Optional", text: "→ 6h00. Nothing depends on this." },
      sessions: [{
        kind: "Run · 18:43", title: "6 km with Bryan", status: "planned",
        at: "2026-08-31T18:43", oneRule: "Hold the announced pace.", sport: "run",
        // 🔴 `place` IS PART OF A VALID WEEK, not decoration. The coverage floor requires it on
        // every training session, so a fixture without one is not "a clean week" -- it is a week
        // missing the field the athlete needs to know where to go.
        place: "East Coast Park",
      }],
    }],
    ...overrides,
  };
}

function publish(ws, name) {
  const file = join(TMP, `${name}.json`);
  writeFileSync(file, JSON.stringify(ws));
  // No --put: nothing is written anywhere but dist/payload.json.
  //
  // 🔴 AND THE ENVIRONMENT ENFORCES THAT, because the flag alone did not. On 2026-09-02 a mutation
  // removed the `process.exit(0)` from `publish.mjs`'s `if (!put)` block; these tests fell straight
  // through to the real `npx wrangler kv key put` and published this fixture over the live week.
  // `sandboxEnv` puts refusing shims for `npx`, `ssh` and `wrangler` in front of PATH, so the
  // reachability of production is decided HERE and not by whatever the source happens to say.
  const r = spawnSync(process.execPath, [PUBLISH, file], {
    encoding: "utf8", cwd: ROOT, env: sandboxEnv(join(TMP, "bin")),
  });
  return { code: r.status, out: r.stdout ?? "", err: r.stderr ?? "" };
}

// The control for the control. A sandbox nobody exercises is a sandbox nobody knows is wired --
// this proves the shims are actually in front of PATH for the command these tests spawn.
test("a spawned publisher cannot reach wrangler or a remote host", () => {
  const r = spawnSync(process.execPath, ["-e", "require('child_process').execFileSync('npx',['--version'],{stdio:'inherit'})"],
    { encoding: "utf8", cwd: ROOT, env: sandboxEnv(join(TMP, "bin")) });
  assert.equal(r.status, 1, "the shim must make npx fail rather than run");
  assert.match(r.stderr, /REFUSED: a test invoked `npx`/,
    "and it must say what it refused, so a fall-through is legible rather than silent");
});

test("a clean week publishes, and says what kinds of night it carries", () => {
  const r = publish(weekState(), "clean");
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /1 days, 1 sessions/);
  // Drift in the bedtime vocabulary is visible HERE or nowhere: `bed.kind` is printed verbatim by
  // the app, so an artifact that renames "Gate" would otherwise change nothing that reports.
  assert.match(r.out, /bedtimes\s+1\/1 nights stated — Optional/);
});

// 🔴 THE REFUSAL. Every field is rendered with textContent, so a tag does not execute -- it
// ARRIVES ON SCREEN AS ANGLE BRACKETS. That is a defect a reader sees and a green suite does not,
// which is why it is caught at the one point every week has to pass through.
test("markup in a published field is REFUSED, and the field is named", () => {
  const ws = weekState();
  ws.days[0].sessions[0].oneRule = "Ease if the average is faster than <b>6:52/km</b>.";
  const r = publish(ws, "markup-session");

  assert.equal(r.code, 1, "a week carrying raw markup must not publish");
  assert.match(r.err, /carry raw markup/);
  assert.match(r.err, /days\[0\]\.sessions\[0\]\.oneRule/, "the operator must be told WHICH field");
});

test("markup anywhere in the payload is refused, not just in sessions", () => {
  const ws = weekState();
  ws.days[0].bed.text = "&rarr; 6h00, a floor rather than a gate.";
  ws.meta.signals = [{ l: "Sleep", v: "5 h 59 min a night &mdash; against your usual 5 h 02 min." }];
  const r = publish(ws, "markup-bed");

  assert.equal(r.code, 1, "an HTML entity is markup too");
  assert.match(r.err, /days\[0\]\.bed\.text/);
  assert.match(r.err, /meta\.signals\[0\]\.v/);
});

// The week's Garmin lines are a NEW published field, and the markup gate reaches them because it
// walks every string in the payload rather than a list of field names. The test above pins that.
test("the week's Garmin lines reach the payload the app serves", () => {
  const ws = weekState();
  const lines = [
    { l: "Sleep", v: "5 h 59 min asleep a night over the last 7 nights, against your usual 5 h 02 min." },
    { l: "Heart rate variability", v: "7-day average 53, below Garmin's normal range of 54 to 73." },
  ];
  ws.meta.signals = lines;
  const r = publish(ws, "signals");

  assert.equal(r.code, 0, r.err);
  const out = JSON.parse(readFileSync(join(TMP, "dist", "payload.json"), "utf8"));
  assert.deepEqual(out.meta.signals, lines);
});

// THE GATE READS THE REDUCED PAYLOAD, NOT THE ARTIFACT -- which is the whole reason dropping a
// field from the allowlist is a real fix rather than a cosmetic one. `note` is the field this was
// found on: it carries <b> in the live week, and it is not published.
test("markup in a field that is NOT published cannot block the week", () => {
  const ws = weekState();
  ws.days[0].sessions[0].note = "Pace missed by <b>−14.7 s/km</b>.";
  const r = publish(ws, "markup-unpublished");

  assert.equal(r.code, 0, "a field the app never sees must not refuse the publish");
  assert.equal(r.err.includes("raw markup"), false);
});

// 🔴 A REFUSAL HAS TO BE PRECISE, because it blocks the whole week and the operator's only recourse
// would be to weaken it. The first version of this gate matched "an angle bracket followed by a
// letter" case-insensitively, which made ANY bracketed word a tag: it refused a legitimate plan on
// `<TBA>`. These cases are the line between markup and ordinary training prose.
test("bracketed words that are not tags do not refuse the week", () => {
  const prose = [
    "<TBA>",                              // a venue not yet announced
    "<w/ Bryan>",                         // shorthand
    "HR <172 bpm, >150 on the last rep",  // two comparisons in one line
    "pace <5:30/km",
    "Kallang <-> home",
    "R&D; the club night",                // an ampersand that is not an entity
  ];
  for (let i = 0; i < prose.length; i++) {
    const ws = weekState();
    ws.days[0].sessions[0].place = prose[i];
    const r = publish(ws, `prose-${i}`);
    assert.equal(r.code, 0, `refused legitimate prose ${JSON.stringify(prose[i])}: ${r.err}`);
  }
});

test("every form of real markup is still caught", () => {
  const markup = ["<b>x</b>", "<em>x</em>", "<a href='y'>z</a>", "<br/>", "<SPAN>x</SPAN>", "&rarr;", "&nbsp;", "&#8594;"];
  for (let i = 0; i < markup.length; i++) {
    const ws = weekState();
    ws.days[0].sessions[0].place = "Kallang " + markup[i];
    const r = publish(ws, `markup-${i}`);
    assert.equal(r.code, 1, `let markup through: ${JSON.stringify(markup[i])}`);
  }
});

// ── plain English, added 2026-09-03 ─────────────────────────────────────────────────────────
//
// 🗣️ WHERE THE LANGUAGE TESTS WENT. Until 2026-09-13 this file held seven tests for four language
// gates (a wiki path, a forecast id, a bare acronym, the acronym false-positive control, the
// private-vocabulary warning, the revision warning, and a plainly-written week). Those gates and
// their tests are now hermes-training-wiki/tools/plain.py and tools/test_plain.py -- one copy,
// exercised in the wiki's guard workflow on every record a push adds. A test here would assert a
// rule this file no longer holds.

// ── THE LENGTH COUNTERS ──────────────────────────────────────────────────────────────────────
//
// MEASUREMENT, NOT A GATE. These ship before any threshold does, because the routine that runs
// this publisher every night at 23:40 is pure transport and cannot fix what a refusal objects to.
// The thresholds come later, derived from what these report over real weeks.
//
// 🔴 AND THIS IS THE FIRST TEST IN THE SUITE THAT FEEDS THE PUBLISHER HTML. Every gate before it
// was exercised on a bare JSON week-state -- which `extractWeekState` accepts, and which skips
// everything that reads the page. A counter nobody runs on an artifact is a counter that reports
// whatever it likes about one.

/** The smallest artifact that is still an artifact: two <h2> sections around a real week-state. */
function artifact(ws, prose = "") {
  return `<!doctype html><html><head><title>W</title></head><body>
<h2>The week</h2><p>Monday. ${prose}</p>
<h2>The arithmetic</h2><p>Forty four point two three kilometres against a ceiling.</p>
<script type="application/json" id="week-state">${JSON.stringify(ws)}</script>
</body></html>`;
}

function publishHtml(ws, name, prose = "") {
  const file = join(TMP, `${name}.html`);
  writeFileSync(file, artifact(ws, prose));
  const r = spawnSync(process.execPath, [PUBLISH, file], {
    encoding: "utf8", cwd: ROOT, env: sandboxEnv(join(TMP, "bin")),
  });
  return { code: r.status, out: r.stdout ?? "", err: r.stderr ?? "" };
}

test("the counters name the longest field AND the path it sits at", () => {
  const ws = weekState();
  ws.days[0].sessions[0].travel = "x".repeat(300);
  const r = publish(ws, "counter-longest");

  assert.equal(r.code, 0, r.err);
  // The path is the half that matters: "travel is 300 chars" sends you looking through seven days.
  assert.match(r.out, /travel\s+longest\s+300 chars.*days\[0\]\.sessions\[0\]\.travel/);
});

test("a field that is absent reports as absent rather than as zero-length", () => {
  // An unwritten field and an empty one are different facts, and `pick` collapses empty to absent
  // upstream. Printing "0 chars" for both would report a week as tighter than it is.
  const r = publish(weekState(), "counter-absent");
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /travel\s+longest\s+0 chars.*\(absent\)/);
});

test("an artifact gets its rendered prose counted, by <h2> and not by class name", () => {
  // Counted from structure rather than styling: two consecutive weeks of the real artifact shared
  // only 13 of ~48 CSS classes, so a class-based counter silently reports zero on a redraw.
  const r = publishHtml(weekState(), "counter-html", "alpha beta gamma delta epsilon");

  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /rendered words on the page\s+\d+/);
  assert.match(r.out, /section\s+\d+\s+The week/);
});

test("a JSON input SAYS the prose counters did not run, rather than passing quietly", () => {
  // `extractWeekState` accepts a bare JSON file and the usage line advertises it, so every prose
  // measurement is unreachable on that input. Silence there reads exactly like a clean page.
  const r = publish(weekState(), "counter-json-bypass");

  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /prose counters SKIPPED — this input is JSON, not an artifact/);
  assert.equal(r.out.includes("rendered words on the page"), false);
});

// ── THE LENGTH THRESHOLDS ────────────────────────────────────────────────────────────────────
//
// Calibrated against the twelve committed payloads in the wiki's published/, which are immutable.
// The property that set every number is the first test below: a freshly planned week passes, and
// only a week that has GROWN trips anything.

function publishStrict(ws, name) {
  const file = join(TMP, `${name}.json`);
  writeFileSync(file, JSON.stringify(ws));
  const r = spawnSync(process.execPath, [PUBLISH, file, "--strict"], {
    encoding: "utf8", cwd: ROOT, env: sandboxEnv(join(TMP, "bin")),
  });
  return { code: r.status, out: r.stdout ?? "", err: r.stderr ?? "" };
}

test("length REFUSES under --strict and merely warns without it", () => {
  // 🔴 THE WHOLE DESIGN IN ONE TEST. training-week-publish runs this at 23:40 as pure transport:
  // it cannot rewrite the artifact and cannot ask, so a length refusal there is an outage with no
  // recovery. A stale phone is a worse failure than a wordy one, so length refuses only when a
  // human is present. The markup gate refuses on both paths; the language gates live in the
  // wiki's tools/plain.py since 2026-09-13 and run there, before a record can reach this file.
  const ws = weekState();
  ws.days[0].sessions[0].travel = "x".repeat(400);
  ws.days[0].sessions[0].intention = "z ".repeat(500);

  const loose = publish(ws, "gate-loose");
  assert.equal(loose.code, 0, "the nightly transport path must still ship");
  assert.match(loose.out, /Over the refuse column, but --strict was not passed/);

  const tight = publishStrict(ws, "gate-strict");
  assert.equal(tight.code, 1, "a human running it must be stopped");
  assert.match(tight.err, /days\[0\]\.sessions\[0\]\.travel: 400 chars/);
});

test("a refusal leaves NO dist/payload.json to be shipped by mistake", () => {
  // Every refusal exits before dist/ is written, so a refused run used to leave LAST run's payload
  // there -- and the ship procedure's next step is `cp dist/payload.json published/<new stem>`.
  // That copies a previous week under a fresh stem while the operator reads a refusal.
  const good = publish(weekState(), "dist-seed");
  assert.equal(good.code, 0, good.err);
  const dist = join(process.env.TODAY_DIST_DIR, "payload.json");
  assert.equal(existsSync(dist), true, "the good run must have written one");

  const ws = weekState();
  ws.days[0].sessions[0].oneRule = "y".repeat(400);
  assert.equal(publishStrict(ws, "dist-refuse").code, 1);
  assert.equal(existsSync(dist), false, "a refusal must leave nothing behind to copy");
});

test("the skill's own good intention passes clean, warn included", () => {
  // 🔴 CALIBRATION GUARD. week-state.md holds this 224-character sentence up as the model answer --
  // it is the one written to replace an intention the athlete called "too technical which i don't
  // understand". A cap that fires on the documented right answer teaches the next session to
  // distrust the cap, so this is pinned rather than left to whoever next edits LIMITS.
  const ws = weekState();
  ws.days[0].sessions[0].intention =
    "This is the first time you have been asked to run faster than your normal easy pace, and the " +
    "first time you are the one setting the pace for other people rather than following someone. " +
    "Worth paying attention to how it feels.";
  assert.equal(ws.days[0].sessions[0].intention.length, 224);

  const r = publishStrict(ws, "gate-exemplar");
  assert.equal(r.code, 0, r.err);
  assert.equal(r.out.includes("longer than this week needs"), false);
});

test("splitting one long field into two still trips the session cap", () => {
  // Every per-field cap can be evaded by moving a sentence next door. The words-per-session cap is
  // the only field-agnostic instrument here, and it is the one that measures what actually grew.
  const ws = weekState();
  const filler = "word ".repeat(60);
  ws.days[0].sessions[0].travel = filler;      // 60 words, under the travel char cap on its own
  ws.days[0].sessions[0].intention = filler;   // another 60
  ws.days[0].sessions[0].oneRule = filler;     // and another

  const r = publishStrict(ws, "gate-split");
  assert.equal(r.code, 1, "the session total must catch what the field caps let through");
  assert.match(r.err, /\d+ words \(warn 160, refuse 200\)/);
});

test("fields on a spent session warn and never refuse", () => {
  // Measured before choosing the severity: this fires on EVERY payload in the corpus, both first
  // publishes included. Refusing it would break tonight, before the skill that emits it changed.
  const ws = weekState();
  ws.days[0].sessions[0].status = "done";
  const r = publishStrict(ws, "gate-spent");

  assert.equal(r.code, 0, "a spent session must never block a publish");
  assert.match(r.out, /field\(s\) on done\/missed\/skipped sessions are published and never drawn/);
});

test("a training session with no place is REFUSED for a person and warns for the cron", () => {
  // 🔴 THE FLOOR. Every other gate in publish.mjs is a ceiling; this is the only one that asks
  // what is MISSING. It exists because a fresh session given the rewritten skill produced a page
  // 60% shorter that passed --strict on its first attempt, having dropped `place` from six of
  // eleven sessions. Short is not the same as good.
  const ws = weekState();
  delete ws.days[0].sessions[0].place;

  const cron = publish(ws, "floor-cron");
  assert.equal(cron.code, 0, "the nightly transport path cannot fix it and must still ship");
  assert.match(cron.out, /1 training session\(s\) are missing something the app draws/);
  assert.match(cron.out, /days\[0\]\.sessions\[0\]: no place/);

  const person = publishStrict(ws, "floor-person");
  assert.equal(person.code, 1, "a person running it must be stopped");
  assert.match(person.err, /no place/);
});

test("an unrecognised kind is CHECKED, because the scope is a denylist and not an allowlist", () => {
  // 🔴 THE DIRECTION IS THE WHOLE POINT. Listing what IS training would let a kind nobody
  // thought of escape the floor silently -- week-state.md's named failure: "any parser is a bet on
  // next week's design, and its failure mode is the bad one -- it does not refuse, it quietly
  // extracts the wrong thing." Listing what is NOT training makes the unknown case fail loudly.
  const ws = weekState();
  delete ws.days[0].sessions[0].place;
  ws.days[0].sessions[0].kind = "Yoga · 18:43";

  const r = publishStrict(ws, "floor-unknown-kind");
  assert.equal(r.code, 1, "a kind this file has never seen must still be held to the floor");
  assert.match(r.err, /no place/);
});

test("a session that is not training is exempt, and the exemption is REPORTED", () => {
  // A week may carry a body scan or a meeting, which have no place or rule to state. The exemption
  // is printed rather than applied silently, so a session can see the denylist did something.
  const ws = weekState();
  delete ws.days[0].sessions[0].place;
  ws.days[0].sessions[0].kind = "Scan · 18:43";

  const r = publishStrict(ws, "floor-exempt");
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /1 exempt by kind/);
});

test("a session word the wiki lists as leaving no record is exempt too: Check, Commitment, Pickup", () => {
  // The wiki's kinds.py is the one list; NOT_TRAINING copies it. W43's "Check 18:00" and W42's
  // "Pickup 05:45" carry no place, and the publisher must not ask them for one.
  for (const kind of ["Check 18:00", "Commitment · estate", "Pickup 05:45"]) {
    const ws = weekState();
    delete ws.days[0].sessions[0].place;
    ws.days[0].sessions[0].kind = kind;
    const r = publishStrict(ws, `floor-exempt-${kind.split(" ")[0].toLowerCase()}`);
    assert.equal(r.code, 0, `${kind}: ${r.err}`);
    assert.match(r.out, /1 exempt by kind/, kind);
  }
});

test("numbers is counted and never refused, because a gym class publishes none", () => {
  // ⚠️ A FLOOR THAT DOES NOT TOLERATE A LEGITIMATE GAP IS A CEILING'S MIRROR IMAGE. Two BFT
  // classes in the live corpus publish no load or percentage at all, so `numbers` at 7/9 is
  // correct rather than a defect. It is reported so a person can judge it, and never enforced.
  const ws = weekState();
  const r = publishStrict(ws, "floor-numbers");
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /numbers\s+0\/1\s+counted, never refused/);
});

// ══ the give-way floor ═══════════════════════════════════════════════════════════════════════
// 🔴 A LADDER WITH NO FLOOR TELLS THE BOX WHAT TO SACRIFICE AND NEVER SAYS WHERE TO STOP.
// artifact-shape.md keeps "If something has to give" untouched because the Hermes box carries the
// week mid-flight and cannot ask. On 2026-09-08 a redraw cut three of its four rungs and the whole
// "Never these" floor, and a repo-wide grep found those lines in no .md file at all.

/** An artifact whose second section is a give-way list with the given body. */
function giveWay(body, name) {
  const ws = weekState();
  const file = join(TMP, `${name}.html`);
  writeFileSync(file, `<!doctype html><html><head><title>W</title></head><body>
<h2>The week</h2><p>Monday, and a run in the evening.</p>
<h2>If something has to give</h2>${body}
<script type="application/json" id="week-state">${JSON.stringify(ws)}</script>
</body></html>`);
  const r = spawnSync(process.execPath, [PUBLISH, file, "--strict"], {
    encoding: "utf8", cwd: ROOT, env: sandboxEnv(join(TMP, "bin")),
  });
  return { code: r.status, out: r.stdout ?? "", err: r.stderr ?? "" };
}

test("a give-way list that states its floor publishes", () => {
  const r = giveWay("<ol><li>Friday's top-up first.</li></ol>" +
    "<p>Never these: Sunday's long run, and the gap between the gym and the evening run.</p>",
    "floor-present");
  assert.equal(r.code, 0, r.err);
});

test("a give-way list with no floor is REFUSED, and the finding names the section", () => {
  const r = giveWay("<ol><li>Friday's top-up first.</li><li>Thursday's last two reps.</li></ol>",
    "floor-absent");
  assert.equal(r.code, 1, "a list of sacrifices with no stated floor must not ship");
  assert.match(r.err, /lists what gives way and never says what does not/);
  assert.match(r.err, /If something has to give/);
});

test("\"do not cut X\" is a RUNG and does not count as a floor", () => {
  // 🔴 THE REGRESSION THIS PINS. The first draft of the check accepted /do not (cut|touch|drop)/,
  // which matched the rung "Do not cut Thursday morning" — so it passed the very artifact it was
  // written to refuse. A rung is a thing that may still go, just later. A floor never goes.
  const r = giveWay("<ol><li>Friday's top-up first.</li>" +
    "<li>Do not cut Thursday morning, it saves 25 points and the record says do not.</li></ol>",
    "floor-rung-only");
  assert.equal(r.code, 1, "a rung worded as a prohibition is still a rung");
});

test("a week that names the section differently warns rather than refusing", () => {
  // The page's layout is redrawn every week and SKILL.md refuses to give a template, so an
  // unmatched heading must not be a refusal — it is a prompt to check by eye.
  const ws = weekState();
  const file = join(TMP, "floor-unnamed.html");
  writeFileSync(file, `<!doctype html><html><head><title>W</title></head><body>
<h2>The week</h2><p>Monday, and a run in the evening.</p>
<h2>Priorities</h2><ol><li>Friday's top-up first.</li></ol>
<script type="application/json" id="week-state">${JSON.stringify(ws)}</script>
</body></html>`);
  const r = spawnSync(process.execPath, [PUBLISH, file, "--strict"], {
    encoding: "utf8", cwd: ROOT, env: sandboxEnv(join(TMP, "bin")),
  });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /no give-way section found by heading/);
});

test("the default path names no session, because a cron reports its whole stdout", () => {
  // 🔴 A PRIVACY RULE THAT LIVES IN ANOTHER SYSTEM'S PROMPT, PINNED HERE WHERE IT CAN FAIL.
  // `training-week-publish` is instructed to report this script's FULL stdout, and its own prompt
  // says: "Never print the artifact body, any session name, any place ... your final report is
  // summarised into a push notification on the athlete's phone." It redacts exactly ONE line -- the
  // `now` line -- because that was the only line naming a session when the prompt was written.
  //
  // So any new line here that prints a title puts a name where the routine has no rule for it, and
  // the routine cannot redact a line nobody told it about. The counters shipped with that defect
  // and this is what stops it coming back.
  const ws = weekState();
  ws.days[0].sessions[0].travel = "x".repeat(300);
  ws.days[0].sessions[0].title = "Sensitive Place Run with Someone";

  const cron = publish(ws, "no-names-cron");
  assert.equal(cron.code, 0, cron.err);
  assert.equal(cron.out.includes("Sensitive Place Run"), false,
    "the default path must not print a session title anywhere");
  assert.match(cron.out, /words per session\s+max \d+\s+\S+ days\[0\]\.sessions\[0\]/,
    "it must still say WHICH session, by address");

  // A person gets the name, because a person has to find the thing.
  const person = publishStrict(ws, "no-names-person");
  assert.match(person.err + person.out, /Sensitive Place Run/);
});

// ── --reconcile: past `planned` sessions against the wiki's reduced Strava records ──────────────
//
// The failure this guards is PR 529 in the wiki (issue 530): the 23:40 routine published Friday's
// gym class as `planned` eleven hours after `raw/strava/` held its record. The routine is pure
// transport by the athlete's ruling, so the repair is the one deterministic match the wiki's own
// reconcile.py already makes -- same date, same class -- and nothing that needs a judgement.
//
// Dates are built off the clock, not hardcoded: "past" and "future" are what every branch here
// reads, and a fixture pinned to a calendar date exercises only one of them after that date.
const sgtDate = (offsetDays) => new Date(Date.now() + offsetDays * 86_400_000 + 8 * 3_600_000).toISOString().slice(0, 10);
const YESTERDAY = sgtDate(-1);
const TOMORROW = sgtDate(2);

/** A wiki root holding only what --reconcile reads: raw/strava/<id>.json with sport and start_local. */
function wikiWith(records, name) {
  const root = join(TMP, `wiki-${name}`);
  mkdirSync(join(root, "raw", "strava"), { recursive: true });
  for (const r of records) {
    writeFileSync(join(root, "raw", "strava", r.file ?? `${r.id}.json`),
      JSON.stringify({ activity_id: String(r.id), sport: r.sport, start_local: r.start_local, distance_m: r.distance_m ?? 0, elapsed_s: r.elapsed_s }));
  }
  return root;
}

/** PR 529's shape: a delivered Friday gym class, a commitment nothing can see, and a session still to come. */
function week529() {
  return weekState({
    days: [
      {
        date: YESTERDAY, dow: "Friday", tag: "Rest",
        sessions: [
          { kind: "Gym 06:15", title: "Balanced 253", status: "planned",
            at: `${YESTERDAY}T06:15`, until: `${YESTERDAY}T07:25`, place: "The gym", oneRule: "Learn the movements." },
          { kind: "Commitment 19:00", title: "Collect your race pack", status: "planned",
            at: `${YESTERDAY}T19:00`, until: `${YESTERDAY}T20:00`, place: "The shop", oneRule: "Bring the QR code." },
        ],
      },
      {
        date: TOMORROW, dow: "Saturday", tag: "Long run",
        sessions: [
          { kind: "Run 06:30", title: "Lion City 15 km", status: "planned", sport: "run",
            at: `${TOMORROW}T06:30`, until: `${TOMORROW}T08:15`, place: "2 Stadium Walk", oneRule: "First 9 km with the group." },
        ],
      },
    ],
  });
}

function publishReconciled(ws, root, name, extra = []) {
  const file = join(TMP, `${name}.json`);
  writeFileSync(file, JSON.stringify(ws));
  const r = spawnSync(process.execPath, [PUBLISH, file, "--reconcile", root, ...extra], {
    encoding: "utf8", cwd: ROOT, env: sandboxEnv(join(TMP, "bin")),
  });
  const payload = existsSync(join(TMP, "dist", "payload.json"))
    ? JSON.parse(readFileSync(join(TMP, "dist", "payload.json"), "utf8")) : null;
  return { code: r.status, out: r.stdout ?? "", err: r.stderr ?? "", payload };
}

test("--reconcile publishes a delivered gym class as done, and leaves the commitment and the future run planned", () => {
  const root = wikiWith([
    { id: 20220486999, sport: "WeightTraining", start_local: `${YESTERDAY}T06:21:01` },
    // A record dated on the FUTURE session's day, so a flag that forgot to check the clock would
    // flip a session that has not happened -- the one thing worse than a stale `planned`.
    { id: 20233828192, sport: "Run", start_local: `${TOMORROW}T06:48:35`, distance_m: 15701 },
  ], "529");
  const r = publishReconciled(week529(), root, "reconcile-529");
  assert.equal(r.code, 0, r.err);
  const [fri, sat] = r.payload.days;
  assert.equal(fri.sessions[0].status, "done", "the class with a record on its date is done");
  assert.equal(fri.sessions[1].status, "planned", "a commitment has no Strava class and is left alone");
  assert.equal(sat.sessions[0].status, "planned", "a session still to come is never touched");
  assert.match(r.out, /done\s+\S+\s+days\[0\]\.sessions\[0\]\s+\[20220486999\]/, "the flip names the record it rests on");
  assert.match(r.out, /planned\s+\S+\s+days\[0\]\.sessions\[1\]\s+no instrument sees/, "the commitment is named as unresolvable, by address");
  // Nothing else on the flipped session moved: the flag is a status flip, not an edit.
  assert.equal(fri.sessions[0].oneRule, "Learn the movements.");
  assert.equal(fri.sessions[0].place, "The gym");
});

test("--reconcile matches on class: a run on the same date does not deliver a gym class", () => {
  const root = wikiWith([{ id: 20220486998, sport: "Run", start_local: `${YESTERDAY}T06:21:01`, distance_m: 6000 }], "class");
  const r = publishReconciled(week529(), root, "reconcile-class");
  assert.equal(r.code, 0, r.err);
  assert.equal(r.payload.days[0].sessions[0].status, "planned");
  assert.match(r.out, /planned\s+\S+\s+days\[0\]\.sessions\[0\]\s+no gym record that day/);
});

test("--reconcile never marks missed: a past run with no record stays planned and is reported", () => {
  const ws = week529();
  ws.days[0].sessions.push({ kind: "Run 19:20", title: "Club intervals", status: "planned", sport: "run",
    at: `${YESTERDAY}T19:20`, until: `${YESTERDAY}T20:30`, place: "The stadium", oneRule: "Reps at threshold." });
  // One run record that day, ten hours from the session: same class, same date, outside the
  // three-hour window. It must not be taken as this session's.
  const root = wikiWith([{ id: 20220486996, sport: "Run", start_local: `${YESTERDAY}T09:00:00`, distance_m: 5000 }], "far");
  const r = publishReconciled(ws, root, "reconcile-missed");
  assert.equal(r.code, 0, r.err);
  assert.equal(r.payload.days[0].sessions[2].status, "planned", "a missing record is not evidence of a missed session");
  assert.doesNotMatch(JSON.stringify(r.payload), /"missed"/, "the flag has no way to write missed at all");
  assert.match(r.out, /planned\s+\S+\s+days\[0\]\.sessions\[2\]\s+no run record that day/);
});

test("--reconcile spends a record once: three runs on one date, the nearest start is the one delivered", () => {
  const ws = week529();
  // Listed morning first and the nearest one LAST, so list-order greed and nearest-first give
  // different answers: only nearest-first delivers the 19:20 session.
  ws.days[0].sessions.push(
    { kind: "Run 06:30", title: "Morning shakeout", status: "planned", sport: "run",
      at: `${YESTERDAY}T06:30`, until: `${YESTERDAY}T07:15`, place: "Home loop", oneRule: "Easy." },
    { kind: "Run 18:30", title: "Early club run", status: "planned", sport: "run",
      at: `${YESTERDAY}T18:30`, until: `${YESTERDAY}T19:30`, place: "The park", oneRule: "Easy." },
    { kind: "Run 19:20", title: "Club intervals", status: "planned", sport: "run",
      at: `${YESTERDAY}T19:20`, until: `${YESTERDAY}T20:30`, place: "The stadium", oneRule: "Reps at threshold." },
  );
  const root = wikiWith([
    // The first fetch was filed as a Walk; the re-fetch under the newer stem corrected it to a Run.
    // The newest stem is the one that counts, and two files are one record, not two.
    { id: 20220486997, sport: "Walk", start_local: `${YESTERDAY}T19:41:00`, distance_m: 6288 },
    { id: 20220486997, sport: "Run", start_local: `${YESTERDAY}T19:41:00`, distance_m: 6288, file: "20220486997--2026-09-19T00-00-00Z.json" },
  ], "once");
  const r = publishReconciled(ws, root, "reconcile-once");
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /reconcile 1 reduced record\(s\)/, "the newest stem wins; two files, one record");
  assert.equal(r.payload.days[0].sessions[4].status, "done", "the 19:20 run is 21 minutes from the record");
  assert.equal(r.payload.days[0].sessions[3].status, "planned", "the 18:30 run is 71 minutes from it, inside the window, and the record is spent");
  assert.equal(r.payload.days[0].sessions[2].status, "planned", "the morning run is 13 hours from it and outside the window");
});

test("--reconcile classes match the wiki's kinds.py: a walk is delivered, a VirtualRun is not a run", () => {
  const ws = week529();
  ws.days[0].sessions.push(
    { kind: "Walk · 19:30", title: "Evening walk", status: "planned",
      at: `${YESTERDAY}T19:30`, until: `${YESTERDAY}T20:15`, place: "The park", oneRule: "Easy." },
    { kind: "Run 06:00", title: "Early run", status: "planned", sport: "run",
      at: `${YESTERDAY}T06:00`, until: `${YESTERDAY}T06:40`, place: "Home loop", oneRule: "Easy." },
  );
  const root = wikiWith([
    { id: 20220486995, sport: "Walk", start_local: `${YESTERDAY}T19:35:00`, distance_m: 3000 },
    { id: 20220486994, sport: "VirtualRun", start_local: `${YESTERDAY}T06:05:00`, distance_m: 5000 },
  ], "classes");
  const r = publishReconciled(ws, root, "reconcile-classes");
  assert.equal(r.code, 0, r.err);
  assert.equal(r.payload.days[0].sessions[2].status, "done", "a Walk record delivers a walk session");
  assert.equal(r.payload.days[0].sessions[3].status, "planned", "a VirtualRun is not in the run class");
});

test("--reconcile without a wiki root is a usage error, and prints titles only under --strict", () => {
  const file = join(TMP, "reconcile-noroot.json");
  writeFileSync(file, JSON.stringify(week529()));
  const bare = spawnSync(process.execPath, [PUBLISH, file, "--reconcile"], {
    encoding: "utf8", cwd: ROOT, env: sandboxEnv(join(TMP, "bin")),
  });
  assert.equal(bare.status, 2);
  assert.match(bare.stderr, /--reconcile needs the wiki root/);

  // The cron reports its whole stdout into a push notification: a title on the default path is a
  // name the routine has no rule to redact. By address there, by name only for a person.
  const root = wikiWith([{ id: 20220486999, sport: "WeightTraining", start_local: `${YESTERDAY}T06:21:01` }], "names");
  const cron = publishReconciled(week529(), root, "reconcile-names-cron");
  assert.equal(cron.out.includes("Balanced 253"), false, "the default path prints no session title");
  const person = publishReconciled(week529(), root, "reconcile-names-person", ["--strict"]);
  assert.match(person.out, /days\[0\]\.sessions\[0\]\s+Balanced 253/);
});

// ── the distance done, and the words that are walks ─────────────────────────────────────────────
//
// Every figure, place and title here is invented.

/** A week around yesterday, so the running total has dates to fall inside. */
function weekAround(sessions) {
  const ws = weekState({ days: [{ date: YESTERDAY, dow: "Friday", sessions }] });
  Object.assign(ws.meta, { weekStart: YESTERDAY, weekEnd: TOMORROW });
  return ws;
}
const ran = (id, sport, hhmm, km, minutes, date = YESTERDAY) =>
  ({ id, sport, start_local: `${date}T${hhmm}:00`, distance_m: km * 1000, elapsed_s: minutes * 60 });
const planned = (kind, title, hhmm, more = {}) =>
  ({ kind, title, status: "planned", at: `${YESTERDAY}T${hhmm}`, until: `${YESTERDAY}T${hhmm}`, place: "East gate", oneRule: "Easy.", ...more });

test("--reconcile writes the distance a run or ride recorded, also on a session already marked done", () => {
  const ws = weekAround([
    planned("Ride · 06:30", "Group ride", "06:30", { sport: "ride", numbers: [{ v: "60 km", l: "distance" }] }),
    planned("Run · 18:00", "Easy run", "18:00", { sport: "run", status: "done" }),
    planned("Walk · 21:00", "Evening walk", "21:00"),
  ]);
  const root = wikiWith([
    ran(900001, "Ride", "06:40", 42.34, 90), ran(900002, "Run", "18:02", 6.06, 40), ran(900003, "Walk", "21:05", 3, 40),
  ], "distance");
  const r = publishReconciled(ws, root, "distance");
  assert.equal(r.code, 0, r.err);
  const [ride, run, walk] = r.payload.days[0].sessions;
  assert.equal(ride.doneKm, 42.3);
  assert.deepEqual(ride.numbers, [{ v: "60 km", l: "distance" }], "the plan's own figure stays beside it");
  assert.equal(run.doneKm, 6.1, "a person marked it done; the distance is still Strava's");
  assert.equal(walk.status, "done");
  assert.equal("doneKm" in walk, false, "only runs and rides are measured by distance");
});

test("--reconcile joins ride legs and a warm-up as the wiki does, and stops at the same gaps", () => {
  const ws = weekAround([
    planned("Ride · 07:00", "Group ride", "07:00", { sport: "ride" }),
    planned("Run · 18:00", "Easy run", "18:00", { sport: "run" }),
  ]);
  const records = [
    ran(900011, "Ride", "06:30", 5, 20),     // ends 06:50, a leg out
    ran(900012, "Ride", "07:00", 40, 120),   // the ride itself, to 09:00
    ran(900013, "Ride", "09:59", 5, 20),     // 59 min later: a leg home
    ran(900014, "Ride", "11:19", 9, 20),     // exactly 60 min after that: another ride
    ran(900015, "Run", "17:40", 1, 10),      // ends 17:50, a warm-up
    ran(900016, "Run", "18:00", 6, 40),
    ran(900017, "Run", "17:00", 2, 10),      // ends 17:10, its own run
  ];
  const [ride, run] = publishReconciled(ws, wikiWith(records, "legs"), "legs").payload.days[0].sessions;
  assert.equal(ride.doneKm, 50);
  assert.equal(run.doneKm, 7);
  // With the near one gone, the run that ended 50 minutes earlier must not take its place.
  const far = wikiWith(records.filter((r) => r.id !== 900015), "legs-far");
  assert.equal(publishReconciled(ws, far, "legs-far").payload.days[0].sessions[1].doneKm, 6);
  // A warm-up that starts on time is nearer the plan than the run it belongs to. The longer overlap wins.
  const late = [ran(900018, "Run", "18:00", 1, 10), ran(900019, "Run", "18:12", 6, 40)];
  const evening = weekAround([planned("Run · 18:00", "Easy run", "18:00", { sport: "run", until: `${YESTERDAY}T19:00` })]);
  assert.equal(publishReconciled(evening, wikiWith(late, "legs-late"), "legs-late").payload.days[0].sessions[0].doneKm, 7);
});

test("the week's run km counts unplanned runs in its dates, and nothing else", () => {
  const ws = weekAround([planned("Run · 18:00", "Easy run", "18:00", { sport: "run" })]);
  ws.meta.doneKm = 99; // a week may not state its own
  ws.days[0].sessions[0].doneKm = 99;
  const root = wikiWith([
    ran(900021, "Run", "18:00", 6, 40), ran(900022, "TrailRun", "07:00", 4.5, 40),
    ran(900023, "VirtualRun", "12:00", 5, 30), ran(900024, "Ride", "09:00", 30, 60),
    ran(900025, "Run", "18:00", 8, 50, sgtDate(-9)),
  ], "week-km");
  assert.equal(publishReconciled(ws, root, "week-km").payload.meta.doneKm, 10.5);

  const bare = publish(ws, "week-km-bare");
  assert.equal(bare.code, 0, bare.err);
  const out = JSON.parse(readFileSync(join(TMP, "dist", "payload.json"), "utf8"));
  assert.equal("doneKm" in out.meta, false, "without the records there is no distance to state");
  assert.equal("doneKm" in out.days[0].sessions[0], false);
});

test("stairs and a hike are walks, and only stairs also take a StairStepper", () => {
  const ws = weekAround([
    planned("Stairs · 06:00", "Stairs one", "06:00"), planned("Stairs · 10:00", "Stairs two", "10:00"),
    planned("Hike · 14:00", "Hill path", "14:00"), planned("Walk · 20:00", "Evening walk", "20:00"),
  ]);
  const root = wikiWith([
    ran(900031, "Walk", "06:05", 1, 30), ran(900032, "StairStepper", "10:05", 0, 30),
    ran(900033, "Hike", "14:05", 5, 60), ran(900034, "StairStepper", "20:05", 0, 30),
  ], "stairs");
  const r = publishReconciled(ws, root, "stairs");
  assert.deepEqual(r.payload.days[0].sessions.map((s) => s.status), ["done", "done", "done", "planned"]);
});

test("the app's give-way list needs a \"never\": --strict refuses it, the nightly run warns", () => {
  const ws = weekState();
  ws.meta.giveWay = { order: [{ what: "Stairs" }], last: { what: "Long run" } };
  const file = join(TMP, "ladder.json");
  const strictRun = () => {
    writeFileSync(file, JSON.stringify(ws));
    return spawnSync(process.execPath, [PUBLISH, file, "--strict"], { encoding: "utf8", cwd: ROOT, env: sandboxEnv(join(TMP, "bin")) });
  };
  const refused = strictRun();
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /"meta\.giveWay" lists what gives way and never says what does not/);
  assert.equal(publish(ws, "ladder-nightly").code, 0, "the nightly job cannot fix a week");

  ws.meta.giveWay.never = ["Add a missed run to another day"];
  assert.equal(strictRun().status, 0);
});
