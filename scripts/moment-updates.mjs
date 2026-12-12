/**
 * The Moments v2 live-layer collector — writes data/moment-updates.json
 * (the project records §5–§6).
 *
 *   MOMENT_UPDATES_MODE=incremental node --env-file=.env.local scripts/moment-updates.mjs   # hourly, in newsdesk.yml
 *   MOMENT_UPDATES_MODE=nightly     node --env-file=.env.local scripts/moment-updates.mjs   # nightly, in sync-bills.yml
 *
 * WHAT THE MODE ACTUALLY SELECTS, because both modes commit and deploy this
 * file and the difference is easy to over-read: `nightly` additionally
 * collects press clusters and regenerates any state summary whose issue moved
 * (flap-guarded). `incremental` regenerates a state summary ONLY on a run
 * where a roll-call vote landed on that question, at most
 * INTRADAY_SUMMARY_CAP (3) revisions or calls per question per ET day, and
 * both modes share ONE budget of MOMENT_SUMMARY_DAILY_CAP (8) summary calls
 * per ET day across all questions (2026-09-25 — see planSummaries and
 * summaryCallsOnDay). EVERYTHING ELSE runs in both — collection (including
 * the roll calls in data/votes.json), the lint, the merge, the floor guard,
 * and **the storage envelopes**. The prune used to be nightly-only, which
 * left HARD_DAY_CEILING and MAX_UPDATES_PER_MOMENT unenforced on 24 of the
 * day's 25 writes; see the prune loop in main() for what that cost
 * (2026-08-09).
 *
 * Needs CONGRESS_API_KEY. ANTHROPIC_API_KEY is optional — without it the
 * decode and summary steps are skipped and every update carries the verbatim
 * government record with `ai: false`.
 *
 * Pure mapping logic lives in scripts/moment-updates-map.mjs (network-free, so
 * tests/moment-updates-collect.unit.spec.ts can exercise the whole selection
 * design with zero mocking) — the same split as scripts/newsdesk.mjs /
 * scripts/newsdesk-match.mjs. This file does the I/O, the ceilings, the LLM
 * calls, and the write.
 *
 * ---------------------------------------------------------------------------
 * THE EDITORIAL LAW (owner-settled 2026-07-25, v2 spec §2):
 *
 *   "Truth about the record, attribution about the spin. When the record
 *    speaks, we say it plainly — numbers, dates, tallies, text — even when
 *    plainness lands harder on one side. Balance is not achieved by blunting
 *    facts. When the record is silent — motive, likelihood, what it really
 *    means — Oravan's voice stops, and named sources speak or nobody does.
 *    Speculation never wears our voice."
 *
 * How this script obeys it:
 *   - Every government-sourced update stores the verbatim action text beside
 *     the decoded one-liner (§2.4), so a wrong decode is falsifiable in a tap.
 *   - Every decoded line is run back through the gate's own three lint layers
 *     BEFORE it is stored. A line that hedges is not repaired and never gets a
 *     second attempt — it is discarded, and the government's own sentence is
 *     stored in its place.
 *   - The model is never shown the previous summary. A "where it stands"
 *     revision is regenerated FROM THE RECORD or not at all, so it cannot
 *     drift away from facts it can no longer check.
 *   - `changed_because` is computed here, from status diffs and update counts.
 *     Asking a model why it rewrote something would be asking it to narrate
 *     motive — exactly the silence the law requires.
 *
 * CONSTITUTIONAL POSTURE, written down because this is the nearest the
 * product comes to the line (v2 spec §6): the hard rule is "AI content is
 * always labeled, and never publishes unless the automated gates pass"
 * (CLAUDE.md, amended 2026-07-25 — this comment quoted the older, retired
 * "human-reviewed before it drives a call" wording until 2026-08-06, which
 * overstated what runs here). What actually holds on this path: an update
 * never drives a call — the phone CTA lives exclusively on the hand-authored
 * vehicle cards — every AI line is labeled `ai: true` in the data, chipped in
 * the UI, lint-gated in both languages before it can land (the one path where
 * the forbidden-vocabulary lint really does run), shipped beside the record it
 * decodes, and committed to git as a diff anyone can read after the fact. It
 * is not read by a person before it publishes, and nothing here says it is.
 * ---------------------------------------------------------------------------
 *
 * SPEND (v2 spec §6; per-token prices re-checked against the current model
 * catalogue on 2026-07-25). Update one-liners: ONE batched
 * claude-haiku-4-5-20251001 call per run, at most MOMENT_UPDATE_BATCH_CAP
 * events, skipped entirely — zero API calls — when the batch is empty, which
 * is the common case (the resolveWithHaiku discipline from
 * scripts/newsdesk.mjs). At $1/$5 per MTok a full 15-event batch is roughly 3K
 * in / 1.5K out ≈ $0.011; ~11 runs on a busy day ≈ $0.12/day. Summaries:
 * claude-sonnet-5-5, EN+ES in ONE call, at most MOMENT_SUMMARY_DAILY_CAP per
 * ET day (nightly and intraday together, since 2026-09-25) and only when
 * summaryNeedsRefresh says the issue actually moved or a vote landed —
 * ~$0.018/moment, so ≤ ~$0.15 on a day that hits the ceiling.
 * MOMENT_UPDATE_DAILY_EVENTS bounds how many events can be decoded in a UTC
 * day at all, which is what makes the black-swan ceiling code-enforced rather
 * than hoped-for. Congress.gov adds at most one free actions request per
 * moment vehicle per run, and only for vehicles that actually moved.
 *
 * INTRADAY SUMMARIES (2026-09-25). An incremental run makes a Sonnet call only
 * for a question a roll-call vote landed on in THAT run (and that survived
 * the prune), and never more than INTRADAY_SUMMARY_CAP (3) calls per question
 * per ET day — counted in `entry.summary_attempts` before each call, in both
 * modes, so a rejected or failed reply spends its slot too. Every call, in
 * either mode, also comes out of the SAME daily budget the nightly always had:
 * MOMENT_SUMMARY_DAILY_CAP (8) calls per ET day across all questions, summed
 * off those counters (summaryCallsOnDay). So the code-enforced ceiling is the
 * one the once-a-night run already had — 8 calls a day, 240 in 30 days — and
 * intraday rewrites spend what the nightly left rather than adding a second
 * allowance on top: the ADDED ceiling is zero calls. In dollars that is
 * ≈ $1.70 per 30 days at ≈ $0.0071 a call ($2/$10 per MTok — Sonnet 5.5's
 * list price, read from Anthropic's pricing page on 2026-09-28, the same as
 * Sonnet 5's — times the brief's ~1,450 in / 420 out; the vote lines add
 * ~50–150 input tokens), or ≈ $4.32 at the ~$0.018/moment this header has carried since
 * 2026-07-25; the token counts behind both are estimates, not measurements.
 * Roll calls on moment vehicles are rare — 11 in data/votes.json from
 * 2026-05-27 to 2026-09-24 — so the expected added cost is cents per month.
 * Reading data/votes.json costs nothing: it is a local file.
 *
 * NO PROMPT CACHING, deliberately: both prompts sit under the models' minimum
 * cacheable prefix (1024 tokens on Haiku 4.5; 512 on Sonnet 5.5 per Anthropic's
 * docs read 2026-09-28, which put Sonnet 5 at 1,024 — whether the summary
 * prompt's fixed prefix clears 512 has not been measured), so a
 * cache_control breakpoint would silently cache nothing while still billing
 * the 1.25x write premium. Do not "optimize" this later without measuring the
 * rendered prompt first. NO BATCH API either: this step must finish before
 * verify-sync.mjs runs in the same job, and the Batches API is an unbounded
 * wait inside it.
 *
 * WRITE DISCIPLINE — the single most important behaviour in this file.
 * writeIfChanged() serializes, byte-compares, and NEVER restamps
 * _meta.generated_at on a no-op run. This script runs hourly; a restamped
 * timestamp alone would produce a commit, a deploy, and a rebuild every hour
 * forever, for no content whatsoever.
 *
 * BOUNDARIES: writes data/moment-updates.json and nothing else. Never touches
 * data/moments.json (hand-authored — that ownership split is what keeps
 * auto-commits and hand edits from contending over one file), data/bills.json,
 * data/coverage.json, or data/sync-state.json's nightly cursor.
 */
import Anthropic from '@anthropic-ai/sdk';
import { execSync } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { cg, mapStatus } from './congress-fetch.mjs';
import { CONGRESS_POLICY, isEndedBill } from '../lib/congress.mjs';
import { COVERAGE_BOX_ON } from '../lib/coverage-switch.mjs';
import { passageState, statusBasisText } from '../lib/floor-text.mjs';
import { MEDIA_BIAS_PATH, PRESS_ALLOWLIST_PATH, loadPressOutletPolicy } from '../lib/press-outlets.mjs';
import { PRESIDENT_STYLE_RULE, presidentStyle } from '../lib/president-style.mjs';
import { partyCountsPassLint, partyRule, partyTotalsPromptText } from '../lib/party-count-rule.mjs';
// The status-label clock, imported rather than copied a fourth time. The
// canonical definition is lib/journey.ts `statusKeyFor`; that file is
// TypeScript and this one is .mjs, and scripts/moment-candidates.mjs already
// carries the script-side twin that tests/journey.unit.spec.ts pins against
// the TS original corpus-wide. Importing the existing twin means a drift can
// only ever happen in ONE place, and that place is already under test.
// moment-candidates.mjs performs no I/O on import (its work sits behind a
// run-directly guard), so this costs nothing at module load.
import { statusKeyFor } from './moment-candidates.mjs';
import {
  extractBillsThisWeekSlugs,
  extractFloorFeedSlugs,
  extractMostViewedSlugs,
  mondayOfWeekET,
} from './newsdesk-match.mjs';
import {
  MAX_REVISIONS,
  RECORD_BEARING_CLASSES,
  RETENTION_DAYS,
  SCHEMA_VERSION,
  STALE_PLACEMENT_PHRASE,
  TEXT_MAX_CHARS,
  dedupeUpdates,
  etDay,
  identityKey,
  liveUpdates,
  lintRevisionText,
  lintUpdateText,
  pruneEntry,
  revisionId,
  revisionsOnDay,
  summaryAttemptsOnDay,
  sameActionKey,
  shiftDay,
  summaryRefreshReason,
  numberGrounding,
  numberParityFailure,
  RECORD_ONLY_MODEL,
  nextSummaryRefusals,
  summaryRefusalWarning,
} from '../lib/moment-updates-gate.mjs';
import {
  actionToCandidate,
  recordDayPositions,
  billLabel,
  congressGovUrlForSlug,
  dailyEventCount,
  fallbackTextFor,
  floorPendingVehicles,
  floorScheduleItems,
  floorTodayItems,
  milestoneOf,
  momentVehicles,
  splitEndedVehicles,
  vehicleActionsPath,
  pressClusterDaysHeld,
  pressClusterToCandidate,
  rollCallCandidates,
  scheduledToCandidate,
  statusDiffToCandidate,
  suppressRedundantStatusChanges,
} from './moment-updates-map.mjs';
import {
  RECHECK_ACCEPT_PATH,
  RECHECK_MODE,
  RECHECK_REPORT_PATH,
  acceptedIds,
  latestActionsBySlug,
  nextRecheckReport,
  renderRecord,
  quoteWords,
  RECHECK_SENTENCES_PER_LINE,
  recheckReportProblems,
  recheckWords,
  amendmentsNamedInStore,
  heldRows,
  isRecheckable,
  parseAcceptFile,
  releaseHeldRow,
  recheckPendingIds,
  recheckStore,
} from '../lib/moment-updates-recheck.mjs';

// ---- caps (v2 spec §6; every one of them code-enforced) ----
const MODE = process.env.MOMENT_UPDATES_MODE === 'nightly' ? 'nightly' : 'incremental';
const BATCH_CAP = Number(process.env.MOMENT_UPDATE_BATCH_CAP ?? 15);
const DAILY_EVENTS = Number(process.env.MOMENT_UPDATE_DAILY_EVENTS ?? 40);
/**
 * "Where it stands" model calls per ET DAY, across every question and both
 * modes — summed off the stored `summary_attempts` counters
 * (summaryCallsOnDay), so it holds across every hourly run. Before 2026-09-25
 * only the once-a-night run made these calls, so a per-run cap WAS a daily
 * cap; intraday rewrites come out of this same budget rather than adding a
 * second one on top of it.
 */
const SUMMARY_DAILY_CAP = Number(process.env.MOMENT_SUMMARY_DAILY_CAP ?? 8);
/**
 * At most this many "Where it stands" revisions or calls per question per ET
 * day before an incremental run stops asking, read off the stored file
 * (revisionsOnDay / summaryAttemptsOnDay), so it holds across every hourly
 * run. The nightly's own call counts toward it; only incremental runs are
 * stopped by it (the nightly keeps its behaviour — see planSummaries).
 */
export const INTRADAY_SUMMARY_CAP = Number(process.env.MOMENT_SUMMARY_INTRADAY_CAP ?? 3);
/**
 * The floor guard never defers a question whose current summary is older
 * than this (or missing): at most one nightly in a row is deferred.
 */
export const FLOOR_GUARD_MAX_DEFER_HOURS = 36;
const PRESS_WINDOW_DAYS = Number(process.env.MOMENT_PRESS_WINDOW_DAYS ?? 1);
export const SUMMARY_WINDOW_DAYS = 14;

const DECODE_MODEL = 'claude-haiku-4-5-20251001';
const SUMMARY_MODEL = 'claude-sonnet-5-5';

const UPDATES_PATH = 'data/moment-updates.json';
// Congress.gov sits behind Cloudflare; this is the browser-shaped UA
// scripts/newsdesk.mjs already proved passes the RSS endpoints (2026-07-23).
const TIER0_USER_AGENT =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

/**
 * The moment an in-flight candidate belongs to. Carried on the object under a
 * `__moment` key and STRIPPED before the update is stored — the update id
 * already hashes the moment id, so persisting it too would be a second copy
 * of the same fact that could drift from the first.
 */
const MOMENT_KEY = '__moment';

const readJSON = (p) => JSON.parse(readFileSync(p, 'utf8'));

/**
 * The UI's own plain-language status vocabulary (messages/*.json,
 * bills.status.*), read on FIRST USE and memoized for the rest of the run.
 * The summary prompt speaks in these phrases so the page and the prose can
 * never disagree about what a status is called — and so the raw enum never
 * reaches the model (first proof run leaked "floor_vote" into
 * published-candidate prose in both languages). Fallback: the token with
 * underscores spaced, still never shown as an enum.
 *
 * Lazy rather than eager for the same reason main() exists: importing this
 * module must perform no I/O, so tests/moment-updates-runner.unit.spec.ts can
 * drive the safety branches with no filesystem and no network.
 */
let statusPhrases = null;
const statusPhrase = (status, lang) => {
  statusPhrases ??= {
    en: readJSON('messages/en.json').bills?.status ?? {},
    es: readJSON('messages/es.json').bills?.status ?? {},
  };
  return statusPhrases[lang]?.[status] ?? String(status).replace(/_/g, ' ');
};

// The run's clock. Pure arithmetic, so it is safe at module scope: every step
// of one run reads the same instant, which is what makes a run's stamps and
// its retention floor agree with each other.
const now = new Date();
const nowISO = now.toISOString();
const todayET = etDay(now);
const todayUTC = nowISO.slice(0, 10);
const retentionFloor = shiftDay(todayET, -RETENTION_DAYS);

/**
 * The run's loaded state. DECLARED here because the collector steps below read
 * it as ambient context; ASSIGNED in loadRunState(), called only from main(),
 * because a bare `import` of this module must not open data/, shell out to
 * git, or construct an API client. Anything a test needs to drive is a
 * parameter of the function it drives — never one of these.
 */
let moments;
let billBySlug;
let originalText;
let store;
let vehicles;
let vehicleSlugs;
/** data/votes.json's rollCalls — the chamber vote record (scripts/sync-votes.mjs). */
let rollCalls;
/** data/floor-signals.json, or null — read only by the floor guard. */
let floorSignals;

function loadRunState() {
  moments = readJSON('data/moments.json');
  const bills = readJSON('data/bills.json');
  billBySlug = new Map(bills.map((b) => [b.full_identifier, b]));
  originalText = existsSync(UPDATES_PATH) ? readFileSync(UPDATES_PATH, 'utf8') : null;
  store = originalText ? JSON.parse(originalText) : { _meta: { schema: SCHEMA_VERSION, generated_at: nowISO } };

  // A vehicle of an ENDED Congress is left out of every step below (no
  // fetch, no candidate, no model call): splitEndedVehicles. Empty until the
  // January switch, so today every vehicle is in scope, as before.
  const split = splitEndedVehicles(momentVehicles(moments));
  vehicles = split.live;
  vehicleSlugs = [...new Set(vehicles.map((v) => v.slug))];
  console.log(`scope: ${vehicles.length} (moment, vehicle) pair(s), ${vehicleSlugs.length} distinct vehicle(s)`);
  if (split.ended.length) {
    console.log(`scope: ${split.ended.length} (moment, vehicle) pair(s) skipped - their Congress has ended (${[...new Set(split.ended.map((v) => v.slug))].join(', ')})`);
  }

  // "What is new" is a diff against the stored file and never a guess — by
  // id, by roll call, and by action (freshCandidates, called from main()).

  // The vote record. Absent is legal (a fresh branch before the first vote
  // sync) and means "no roll calls known", never an error.
  const votes = existsSync('data/votes.json') ? readJSON('data/votes.json') : null;
  rollCalls = Array.isArray(votes?.rollCalls) ? votes.rollCalls : [];
  floorSignals = existsSync('data/floor-signals.json') ? readJSON('data/floor-signals.json') : null;
  console.log(
    `vote record: ${rollCalls.length} roll call(s) in data/votes.json (updated ${votes?._meta?.updatedAt ?? 'never'}, cursor house ${votes?._meta?.cursor?.house ?? '-'} / senate ${votes?._meta?.cursor?.senate ?? '-'})`,
  );
}

/**
 * Does the bill's stored status follow from the sentence it was read from?
 * Today every corpus bill passes (3,218 of 3,218 on 2026-09-25); a bill that
 * does not carries a status some other path wrote, and a status change on it
 * is not allowed to buy a summary rewrite (the flap guard).
 * @param {Record<string, any>|undefined} bill
 */
export function statusUnsupported(bill) {
  if (!bill?.status) return false;
  return bill.status !== mapStatus(statusBasisText(bill));
}

/** Tag a candidate with its moment and collect it. */
function push(out, momentId, candidate) {
  if (!candidate) return;
  candidate[MOMENT_KEY] = momentId;
  out.push(candidate);
}

/* ------------------------------------------------------------------ *
 * 1 · status changes — zero network, HEAD vs the working corpus.
 * ------------------------------------------------------------------ */
function collectStatusChanges() {
  let head;
  try {
    head = JSON.parse(
      execSync('git show HEAD:data/bills.json', {
        encoding: 'utf8',
        maxBuffer: 512 * 1024 * 1024,
        // Silence git's "exists on disk, but not in HEAD" — a red fatal: in a
        // green log is exactly the noise that trains people to stop reading.
        stdio: ['ignore', 'pipe', 'ignore'],
      }),
    );
  } catch {
    console.log('status changes: no HEAD:data/bills.json to diff against — skipping');
    return [];
  }
  // The pre-state MUST come from HEAD: congress-fetch.mjs's refreshBillFields
  // mutates the corpus IN PLACE, so an in-memory "before" would already be the
  // "after" by the time this step runs in the same job.
  const headBySlug = new Map(head.map((b) => [b.full_identifier, b]));
  const out = [];
  for (const { momentId, slug } of vehicles) {
    push(
      out,
      momentId,
      statusDiffToCandidate({
        momentId,
        vehicle: slug,
        before: headBySlug.get(slug),
        after: billBySlug.get(slug),
        billUrl: congressGovUrlForSlug(slug),
        recordedAt: nowISO,
      }),
    );
  }
  console.log(`status changes: ${out.length} candidate(s)`);
  return out;
}

/* ------------------------------------------------------------------ *
 * 2 · vehicle actions — one /actions request per vehicle that moved.
 * ------------------------------------------------------------------ */

/** Newest stored congress_actions day for a vehicle, across every moment. */
function newestStoredDay(slug) {
  let newest = null;
  for (const [key, entry] of Object.entries(store)) {
    if (key === '_meta') continue;
    for (const u of entry?.updates ?? []) {
      if (u?.vehicle !== slug || u.source?.kind !== 'congress_actions') continue;
      if (!newest || String(u.day) > newest) newest = String(u.day);
    }
  }
  return newest;
}

async function collectVehicleActions() {
  const out = [];
  for (const slug of vehicleSlugs) {
    const stored = newestStoredDay(slug);
    const lastAction = billBySlug.get(slug)?.last_action_date ?? null;
    // Fetch when the corpus has moved past what we already store, or when we
    // have never stored an action for this vehicle. A vehicle that has not
    // moved costs zero requests.
    if (stored && lastAction && lastAction <= stored) {
      console.log(`  actions ${slug}: skipped (stored through ${stored}, corpus at ${lastAction})`);
      continue;
    }

    let actions;
    let total = null;
    try {
      // The vehicle's OWN Congress, from its slug (vehicleActionsPath,
      // 2026-11-12): never the tracked number, which after the switch would
      // read the next Congress's bill of the same number into this question.
      // A slug with no Congress throws here and is skipped like any failed fetch.
      const page = await cg(vehicleActionsPath(slug), { limit: 250 });
      actions = page.actions ?? [];
      total = Number.isInteger(page.pagination?.count) ? page.pagination.count : null;
    } catch (e) {
      console.error(`  actions ${slug} FAILED: ${e.message}`);
      continue;
    }

    // The record's own same-day order, read off this response's list
    // (recordDayPositions, 2026-11-14). Null where the list is not the shape
    // it is read as, so those rows keep the old order.
    const positions = recordDayPositions(actions, { total });
    const momentIds = vehicles.filter((v) => v.slug === slug).map((v) => v.momentId);
    let kept = 0;
    for (const [index, action] of actions.entries()) {
      const day = String(action?.actionDate ?? '').slice(0, 10);
      if (!day) continue;
      // Never collect an event the very next prune would delete, and never a
      // date the record does not support.
      if (day < retentionFloor || day > todayET) continue;
      for (const momentId of momentIds) {
        const c = actionToCandidate({
          momentId,
          vehicle: slug,
          action,
          billUrl: congressGovUrlForSlug(slug),
          recordedAt: nowISO,
          dayPosition: positions[index],
        });
        if (!c) continue;
        push(out, momentId, c);
        kept++;
      }
    }
    const milestones = actions.filter((a) => milestoneOf(a)).length;
    console.log(
      `  actions ${slug}: ${actions.length} action(s), ${milestones} milestone match(es), ${kept} candidate(s) inside retention`,
    );
  }
  console.log(`vehicle actions: ${out.length} candidate(s)`);
  return out;
}

/* ------------------------------------------------------------------ *
 * 4b · the nightly re-check of every stored line against the record
 *      (owner, 2026-11-14, answer 92 a). Nightly only.
 *
 * MODE: RECHECK_MODE (lib/moment-updates-recheck.mjs), one committed line,
 * shipped 'report': the comparison runs in full and writes nothing to
 * data/moment-updates.json; it only reports (log lines, a step-summary table,
 * data/record-recheck-report.json for pipeline-health). Everything below
 * about corrections, held rows, re-collection and the follow-up applies in
 * 'apply' mode only.
 *
 * The rules, the outcomes and the guards are lib/moment-updates-recheck.mjs;
 * this does the fetching, the logging and the step summary.
 *
 * WHEN. After tonight's collection is merged and pruned, so a row is judged
 * against every action the run has already stored (an action another stored
 * row quotes is never taken as this row's rewording), then the store is
 * pruned again so a corrected row folds into a twin as any row would.
 *
 * WHAT IT FETCHES. One whole action list per bill that has a re-checkable row,
 * and one per amendment such a row names (rule 6), from Congress.gov (free; at
 * most RECHECK_MAX_PAGES requests each; about 6 a night today).
 *
 * WHAT A CORRECTED ROW PRINTS. Its stored line was written from the earlier
 * words, so it never survives the correction: the row prints the record's new
 * words, quoted (fallbackTextFor, `ai: false`), then a decode of the new words
 * is asked for in a call of its own (decodeUpdates, the same lint as every
 * line). A decode that fails, is refused or is skipped leaves the quote.
 * A quote the update lint refuses is never written: the row is HELD (hidden).
 * Cost: about 100 input and 60 output tokens per corrected row on Haiku 4.5
 * ($1/$5 per million) inside one call with the usual prompt, about $0.0004 to
 * $0.002 on a night with a correction, nothing on a night without one.
 *
 * WHEN IT FAILS. Anything it throws is caught: the night's collection and
 * summaries still run and are written, the re-check writes nothing, and the
 * step ends red (process.exitCode) so a person sees it. A refused night
 * (lib/moment-updates-recheck.mjs's guards) ends red the same way; the
 * runbook docs/runbooks/record-recheck.md says how a person lets a real batch
 * through for one night (data/record-recheck-accept.json).
 * ------------------------------------------------------------------ */

/** The most pages of 250 actions read for one bill's or amendment's whole list. */
const RECHECK_MAX_PAGES = 4;

/**
 * One WHOLE action list, every page, with the count and the request the
 * response gives. `fetchPage` is injectable for tests. Throws on a failed
 * request; the caller then skips that list.
 * @param {string} path a Congress.gov path ending /actions
 * @param {(path: string, params: { limit: number, offset: number }) => Promise<any>} [fetchPage]
 * @returns {Promise<{ actions: any[], total: number|null, request: Record<string, any>|null }>}
 */
export async function fetchWholeActionList(path, fetchPage = cg) {
  const actions = [];
  let total = null;
  let request = null;
  for (let page = 0; page < RECHECK_MAX_PAGES; page++) {
    const res = await fetchPage(path, { limit: 250, offset: page * 250 });
    const got = Array.isArray(res?.actions) ? res.actions : [];
    total = Number.isInteger(res?.pagination?.count) ? res.pagination.count : null;
    request ??= res?.request && typeof res.request === 'object' ? res.request : null;
    actions.push(...got);
    if (total === null || got.length === 0 || actions.length >= total) break;
  }
  return { actions, total, request };
}

/** "119-samdt-6776" -> "/amendment/119/samdt/6776/actions". */
export function amendmentActionsPath(key) {
  const [congress, type, number] = String(key).split('-');
  return `/amendment/${congress}/${type}/${number}/actions`;
}

/**
 * The night's re-check report, as markdown for the step summary: one table
 * row per stored line the comparison changed, would change, or left, with
 * what the record holds now; then the bills it could not check.
 * @param {Record<string, any>} result recheckStore's result
 * @param {{ mode?: 'report'|'apply' }} [opts]
 */
export function recheckSummaryMarkdown(result, { mode = 'apply' } = {}) {
  const cell = (t) => String(t ?? '').replace(/\|/g, '\\|').replace(/\s+/g, ' ').trim();
  // Markdown: each quoted text escaped (quoteWords), at most
  // RECHECK_SENTENCES_PER_LINE of the record's sentences per row, the
  // nearest to the stored words; the report file keeps them all.
  const q = (t) => quoteWords(t, { md: true });
  const rec = (note, sentences, stored) => renderRecord(note, sentences, { md: true, max: RECHECK_SENTENCES_PER_LINE, near: stored });
  const would = mode === 'report' || Boolean(result.refused);
  const verdict = {
    reworded: would ? 'would correct' : "corrected to the record's words",
    withdrawn: would ? 'would withdraw' : 'withdrawn (the record no longer holds it)',
    held: would ? 'would hold' : "held back (the record's new words fail the update lint, so the row is hidden)",
    reinstated: would ? 'would reinstate' : 'reinstated (the record holds it again)',
  };
  const lines = ['### Record re-check of stored update lines', ''];
  if (mode === 'report') lines.push('**Report only: nothing in data/moment-updates.json was changed.** Automatic correction is switched off (`RECHECK_MODE` in lib/moment-updates-recheck.mjs).', '');
  if (result.refused) lines.push(`**Refused, nothing changed:** ${result.refused}. To accept these rows for one night, see docs/runbooks/record-recheck.md.`, '');
  for (const b of result.suspectBills ?? []) lines.push(`**The source looks wrong for ${b.slug}:** ${b.why}. Its lines below are unconfirmed, not differences.`, '');
  lines.push(`${result.checked} of ${result.recheckable ?? '?'} re-checkable stored row(s) checked; ${result.changes.length} ${would ? 'would change' : 'changed'}; ${(result.leftRows ?? []).length} left as they are.`, '');
  const rows = [
    ...result.changes.map((c) => [
      verdict[c.kind] + (c.accepted ? ' (accepted for tonight)' : ''),
      c.momentId,
      c.newId && c.newId !== c.id ? (would ? `${c.id} (would become ${c.newId})` : `${c.id} → ${c.newId}`) : c.id,
      c.day,
      q(c.was),
      rec(c.note, c.record, c.was),
      c.how ?? '',
    ]),
    ...(result.leftRows ?? []).map((l) => ['left as it is', l.momentId, l.id, l.day, q(l.stored), rec(l.note, l.record, l.stored), l.why]),
    ...(result.newerRows ?? []).map((n) => ['newer than the list (not judged)', n.momentId, n.id, n.day, q(n.stored), `the list's newest action is dated ${n.newest}`, '']),
    ...(result.unconfirmed ?? []).map((u) => [`unconfirmed (${u.verdict}; the source looked wrong)`, u.momentId, u.id, u.day, q(u.was ?? u.stored), rec(u.note, u.record, u.was ?? u.stored), '']),
  ];
  if (rows.length) {
    lines.push('| What | Question | Row | Day | Stored words | What the record holds now | Why |', '| --- | --- | --- | --- | --- | --- | --- |');
    for (const r of rows) lines.push(`| ${r.map(cell).join(' | ')} |`);
    lines.push('');
  }
  for (const k of result.skipped) lines.push(`- not checked: ${k}`);
  return `${lines.join('\n')}\n`;
}

/** The update lint on a row's printed line, both languages (lintPair) plus the length ceiling. */
function recheckLint(row) {
  const out = [...lintPair(row.text, row.class, row.source?.outlet_names ?? [])];
  for (const lang of ['en', 'es']) {
    if (String(row.text?.[lang] ?? '').length > TEXT_MAX_CHARS) out.push(`${lang}: longer than ${TEXT_MAX_CHARS} characters`);
  }
  return out;
}

async function recheckStoredLines() {
  const slugs = new Set();
  for (const [key, entry] of Object.entries(store)) {
    if (key === '_meta') continue;
    for (const u of entry?.updates ?? []) {
      // A vehicle this run does not read (an ended Congress's) is not fetched.
      if (isRecheckable(u, retentionFloor) && vehicleSlugs.includes(u.vehicle)) slugs.add(u.vehicle);
    }
  }
  const lists = new Map();
  for (const slug of [...slugs].sort()) {
    try {
      lists.set(slug, await fetchWholeActionList(vehicleActionsPath(slug)));
    } catch (e) {
      console.error(`  recheck ${slug}: list FAILED: ${e.message} — not checked tonight`);
    }
  }
  const amendmentLists = new Map();
  for (const key of amendmentsNamedInStore(store, { now })) {
    try {
      amendmentLists.set(key, await fetchWholeActionList(amendmentActionsPath(key)));
    } catch (e) {
      console.warn(`  recheck amendment ${key}: list FAILED: ${e.message} — rows naming it are left as they are`);
    }
  }
  // The one-night override (docs/runbooks/record-recheck.md). Read in APPLY
  // mode only; a malformed file accepts nothing and says so.
  let accept = new Set();
  if (RECHECK_MODE === 'apply' && existsSync(RECHECK_ACCEPT_PATH)) {
    const { value: raw, problems } = parseAcceptFile(readFileSync(RECHECK_ACCEPT_PATH, 'utf8'));
    if (problems.length) for (const p of problems) console.error(`::error::moment-updates record re-check: ${p} — nothing is accepted`);
    else accept = acceptedIds(raw, todayET);
    if (accept.size) console.log(`  recheck: ${accept.size} row(s) accepted for ${todayET} by ${RECHECK_ACCEPT_PATH}`);
  }
  // The bills the collector reads tonight: the same scope the fetch above
  // used, so an ENDED Congress's rows are out of scope in both places.
  const scope = new Set(vehicleSlugs);
  const latestBySlug = latestActionsBySlug(billBySlug.values());
  const result = recheckStore(store, lists, { now, fallbackText: fallbackTextFor, lintText: recheckLint, amendmentLists, accept, scope, latestBySlug, perBill: RECHECK_MODE === 'report' });
  const report = RECHECK_MODE === 'report';
  const applied = !report && !result.refused;
  const would = report || result.refused;
  console.log(
    `record re-check (${report ? 'REPORT ONLY: nothing is written to data/moment-updates.json' : 'apply'}): ${result.checked} of ${result.recheckable} re-checkable stored row(s) checked on ${lists.size} bill(s) and ${amendmentLists.size} amendment(s); ${result.changes.length} ${would ? 'would change' : 'changed'}, ${result.leftRows.length} left as they are, ${result.newerRows.length} newer than their list${result.outOfScope ? `; ${result.outOfScope} row(s) out of scope (their bill is not read tonight: an ended Congress's)` : ''}${result.suspectBills.length ? `; ${result.unconfirmed.length} unconfirmed on ${result.suspectBills.length} bill(s) whose source looked wrong` : ''}${result.refused ? '; REFUSED' : ''}`,
  );
  for (const k of result.skipped) console.log(`  recheck skipped ${k}`);
  if (result.recheckable > 0 && result.checked === 0) {
    console.error(
      `::error::moment-updates record re-check checked 0 of ${result.recheckable} re-checkable row(s) tonight: every list failed or was rejected (${result.skippedBills.map((b) => `${b.slug}: ${b.why}`).join('; ')})`,
    );
  }
  // One line per row the comparison found, in both modes: what is stored,
  // what the record holds now (renderRecord: only the record's words inside
  // quotation marks, rule 6), and what it did or would do.
  for (const c of result.changes) {
    const verdict = (would ? { reworded: 'would correct', withdrawn: 'would withdraw', held: 'would hold', reinstated: 'would reinstate' } : { reworded: 'corrected', withdrawn: 'withdrawn', held: 'held', reinstated: 'reinstated' })[c.kind];
    const line = `moment-updates record re-check REPORT: ${verdict} ${c.momentId}/${c.id} (${c.vehicle} ${c.day}, /questions/${c.momentId}) — stored: ${quoteWords(c.was)} — ${renderRecord(c.note, c.record)}${c.how ? ` — ${c.how}` : ''}`;
    console.log(would ? `::notice::${line}` : `  ${line}`);
  }
  for (const n of result.newerRows) {
    console.warn(`::warning::moment-updates record re-check: ${n.momentId}/${n.id} (${n.vehicle} ${n.day}) is dated after the newest action on its bill's list (${n.newest}); not judged tonight`);
  }
  for (const l of result.leftRows) {
    console.warn(`::warning::moment-updates record re-check REPORT: left ${l.momentId}/${l.id} (${l.vehicle} ${l.day}, /questions/${l.momentId}) — stored: ${quoteWords(l.stored)} — ${renderRecord(l.note, l.record)} — ${l.why}`);
  }
  // A bill whose list looked wrong: its rows are UNCONFIRMED, never REPORTs.
  for (const b of result.suspectBills) {
    console.warn(`::warning::moment-updates record re-check: the source looks wrong for ${b.slug} tonight; its lines are unconfirmed, not reported as differences: ${b.why}`);
  }
  for (const u of result.unconfirmed) {
    console.log(`  moment-updates record re-check UNCONFIRMED (the source looked wrong): ${u.verdict} ${u.momentId}/${u.id} (${u.vehicle} ${u.day}) — stored: ${quoteWords(u.was ?? u.stored)} — ${renderRecord(u.note, u.record)}`);
  }
  if (result.refused) console.error(`::error::moment-updates record re-check refused: ${result.refused}. Nothing was changed; docs/runbooks/record-recheck.md says how to accept these rows for one night.`);
  if (process.env.GITHUB_STEP_SUMMARY && (result.changes.length || result.leftRows.length || result.unconfirmed.length || result.refused || result.skippedBills.length)) {
    try {
      appendFileSync(process.env.GITHUB_STEP_SUMMARY, recheckSummaryMarkdown(result, { mode: RECHECK_MODE }));
    } catch (e) {
      console.warn(`recheck: step summary not written: ${e.message}`);
    }
  }
  // What is still unresolved, kept across nights for pipeline-health
  // (nextRecheckReport). Its own file, never data/moment-updates.json;
  // written only when what it says changes.
  writeRecheckReport(nextRecheckReport(readRecheckReport(), result, { today: todayET, applied }));

  if (report) return { mode: 'report', refused: null, corrected: [], recollect: [] };
  if (result.refused) return { mode: 'apply', refused: result.refused, corrected: [], recollect: [] };
  store = result.store;
  return {
    mode: 'apply',
    refused: null,
    corrected: result.changes.filter((c) => c.kind === 'reworded').map((c) => ({ momentId: c.momentId, id: c.newId })),
    // A withdrawn row's day is read again from the list already in hand
    // (recollectDayCandidates): the record may have replaced the line with
    // one the collector would collect, and without this it waits until the
    // bill next moves.
    recollect: result.changes
      .filter((c) => c.kind === 'withdrawn')
      .map((c) => ({ momentId: c.momentId, vehicle: c.vehicle, day: c.day, list: lists.get(c.vehicle) }))
      .filter((x) => x.list),
  };
}

/** The committed report file, or null when absent or unreadable (a fresh start). */
function readRecheckReport() {
  if (!existsSync(RECHECK_REPORT_PATH)) return null;
  try {
    const v = JSON.parse(readFileSync(RECHECK_REPORT_PATH, 'utf8'));
    return recheckReportProblems(v).length ? null : v;
  } catch {
    return null;
  }
}

/** Write the report file only when its bytes change (no restamp, no commit for nothing). */
function writeRecheckReport(next) {
  const text = `${JSON.stringify(next, null, 2)}\n`;
  const before = existsSync(RECHECK_REPORT_PATH) ? readFileSync(RECHECK_REPORT_PATH, 'utf8') : null;
  if (before === text) return;
  writeFileSync(RECHECK_REPORT_PATH, text);
  console.log(`record re-check: wrote ${RECHECK_REPORT_PATH} (${Object.keys(next.rows).length} unresolved row(s), ${Object.keys(next.unchecked).length} bill(s) not checked)`);
}

/**
 * Run a stage of the re-check so that nothing it does can cost the night
 * anything else. A throw anywhere inside it restores the store as it was
 * before it ran (`getStore`/`setStore`), is logged as an error naming the
 * stage, and is reported as `failed: 'threw'`; a refused night is
 * `failed: 'refused'`. The caller turns either into a red step after
 * everything else is written. Used for the comparison and for its follow-up.
 * @param {() => Promise<any>} run
 * @param {() => Record<string, any>} getStore
 * @param {(s: Record<string, any>) => void} setStore
 * @param {string} [stage] how the error line names it
 * @returns {Promise<{ failed: null|'refused'|'threw', mode: 'report'|'apply'|null, corrected: { momentId: string, id: string }[], recollect: any[] }>}
 */
export async function guardedRecheck(run, getStore, setStore, stage = 'record re-check') {
  const before = getStore();
  try {
    const r = await run();
    if (r?.refused) return { failed: 'refused', mode: r?.mode ?? null, corrected: [], recollect: [] };
    return { failed: null, mode: r?.mode ?? null, corrected: r?.corrected ?? [], recollect: r?.recollect ?? [] };
  } catch (e) {
    setStore(before);
    console.error(`::error::moment-updates ${stage} failed and changed nothing: ${e?.stack ?? e}`);
    return { failed: 'threw', mode: null, corrected: [], recollect: [] };
  }
}

/**
 * The candidates a withdrawn row's day yields when read again from the same
 * list (the record may have replaced the line with a longer one the hourly
 * path would only collect when the bill next moves). The ordinary intake
 * rules decide (actionToCandidate: milestones and votes only; the record's
 * same-day position stored), then the ordinary "is it new", "would the prune
 * keep it" and daily-ceiling tests. Pure but for the clock-free inputs passed.
 * @param {{ momentId: string, vehicle: string, day: string, list: { actions: any[], total: number|null } }[]} days
 * @param {Record<string, any>} storeArg
 * @param {{ now: Date, recordedAt: string, room: number }} opts
 */
export function recollectDayCandidates(days, storeArg, { now: nowArg, recordedAt, room }) {
  const out = [];
  const seen = new Set();
  // Words any stored row of the vehicle already quotes, on any day: an action
  // the record moved to another day is already on the timeline under its old
  // day (the comparison left it there), and is never collected twice.
  const quoted = new Set();
  for (const [k, entry] of Object.entries(storeArg ?? {})) {
    if (k === '_meta') continue;
    for (const u of entry?.updates ?? []) if (u?.record?.action_text) quoted.add(`${u.vehicle}|${recheckWords(u.record.action_text).join(' ')}`);
  }
  for (const { momentId, vehicle, day, list } of days ?? []) {
    if (seen.has(`${momentId}|${vehicle}|${day}`)) continue;
    seen.add(`${momentId}|${vehicle}|${day}`);
    const positions = recordDayPositions(list.actions, { total: list.total });
    list.actions.forEach((action, i) => {
      if (String(action?.actionDate ?? '').slice(0, 10) !== day) return;
      if (quoted.has(`${vehicle}|${recheckWords(action.text).join(' ')}`)) return;
      const c = actionToCandidate({ momentId, vehicle, action, billUrl: congressGovUrlForSlug(vehicle), recordedAt, dayPosition: positions[i] });
      if (c) out.push({ ...c, [MOMENT_KEY]: momentId });
    });
  }
  const { kept } = survivingCandidates(freshCandidates(out, storeArg), storeArg, nowArg);
  return kept.slice(0, Math.max(0, room));
}

/**
 * The re-check's follow-up, after it has written: ONE decode call (skipped
 * when there is nothing to ask) for
 *   - each row corrected tonight: a plain-language line of the new words
 *     replaces the quote when it passes the lint (assignUpdateText);
 *   - each HELD row in the store: the first decode that passes the lint is
 *     printed and the row shows again (releaseHeldRow); otherwise it stays
 *     held and the run warns, every night;
 *   - the candidates of a withdrawn row's day, read again (recollectDayCandidates),
 *     stored like any collected action (a line that fails the lint is dropped,
 *     exactly as in the main path).
 * Mutates the store; prunes it after a merge.
 */
async function recheckFollowUp(anthropic, recheck) {
  const findRow = (momentId, id) => (store[momentId]?.updates ?? []).find((u) => u.id === id);
  const clone = (momentId, row) => ({ ...structuredClone(row), [MOMENT_KEY]: momentId });
  const corrected = (recheck.corrected ?? []).map(({ momentId, id }) => findRow(momentId, id) && clone(momentId, findRow(momentId, id))).filter(Boolean);
  const held = heldRows(store).map(({ momentId, id }) => clone(momentId, findRow(momentId, id)));
  const room = Math.max(0, DAILY_EVENTS - dailyEventCount(store, todayUTC));
  const fresh = recollectDayCandidates(recheck.recollect ?? [], store, { now, recordedAt: nowISO, room });
  const batch = [...corrected, ...held, ...fresh].slice(0, BATCH_CAP);
  const overflow = [...corrected, ...held, ...fresh].slice(BATCH_CAP);
  if (!batch.length && !overflow.length) return;
  const decoded = await decodeUpdates(anthropic, batch);
  assignUpdateText(batch, overflow, decoded);
  console.log(
    `recheck follow-up: ${batch.length} line(s) (${corrected.length} corrected, ${held.length} held, ${fresh.length} re-collected) ${anthropic ? `asked of one decode call, ${decoded.size} returned` : 'not decoded: ANTHROPIC_API_KEY unset, so no call; each keeps the record quote (a held row stays held)'}`,
  );

  for (const c of corrected) {
    const row = findRow(c[MOMENT_KEY], c.id);
    if (!row) continue;
    row.text = c.text;
    row.ai = c.ai;
    console.log(`  recheck: ${c.id} now prints ${c.ai ? "a decode of the record's new words" : "the record's new words, quoted"}`);
  }
  for (const c of held) {
    const momentId = c[MOMENT_KEY];
    const entry = store[momentId];
    const i = (entry?.updates ?? []).findIndex((u) => u.id === c.id);
    if (i < 0) continue;
    if (recheckLint(c).length === 0) {
      entry.updates[i] = releaseHeldRow(entry.updates[i], c.text, c.ai, now);
      console.log(`  recheck: held row ${momentId}/${c.id} shows again with ${c.ai ? 'a decode' : 'the quote'} of ${quoteWords(c.record.action_text)}`);
    }
  }
  const merged = [];
  for (const c of fresh) {
    const momentId = c[MOMENT_KEY];
    if (recheckLint(c).length) {
      console.error(`  recheck re-collect DROPPED ${c.id} (${c.class} ${c.vehicle} ${c.day}) — even the verbatim record fails the lint`);
      continue;
    }
    const row = { ...c };
    delete row[MOMENT_KEY];
    store[momentId].updates = dedupeUpdates(store[momentId].updates ?? [], [row]);
    merged.push(`${momentId}/${row.id} (${row.class} ${row.vehicle} ${row.day}): "${row.record.action_text}"`);
  }
  for (const m of merged) console.log(`  recheck re-collected ${m}`);
  if (merged.length) pruneStore(store, moments, { now, mode: MODE });
}

/**
 * Every night while a row stays HELD, say so (the runbook's "Held rows"
 * section has the fix). Returns the count.
 */
function warnHeld() {
  const held = heldRows(store);
  for (const h of held) {
    console.warn(
      `::warning::moment-updates record re-check: ${h.momentId}/${h.id} (${h.vehicle} ${h.day}) is HELD since ${h.since} — the record's words ${quoteWords(h.words)} fail the update lint and no decode has passed yet, so the line is hidden; see docs/runbooks/record-recheck.md, section Held rows`,
    );
  }
  return held.length;
}

/* ------------------------------------------------------------------ *
 * 2b · roll calls — data/votes.json, zero network (Phase 0, 2026-09-25).
 *
 * The chamber's own vote record, synced by scripts/sync-votes.mjs minutes
 * before this step in BOTH workflows (nightly in sync-bills.yml, intraday in
 * newsdesk.yml). Collected AFTER the /actions path on purpose: when both see
 * the same roll call in one run they hash to the same id, and the first one
 * collected is the one kept — so an existing /actions-shaped row is never
 * displaced by this path, and this path only adds what /actions has not
 * caught up to yet.
 * ------------------------------------------------------------------ */
function collectRollCalls() {
  const out = rollCallCandidates({ vehicles, rollCalls, retentionFloor, todayET, recordedAt: nowISO });
  console.log(`roll calls (data/votes.json): ${out.length} candidate(s) on moment vehicles inside retention`);
  return out;
}

/* ------------------------------------------------------------------ *
 * 3 · tier-0 government feeds -> `scheduled`.
 * ------------------------------------------------------------------ */
const TIER0_SOURCES = [
  { label: 'house-floor-today', url: () => 'https://www.congress.gov/rss/house-floor-today.xml', kind: 'floor_today' },
  { label: 'senate-floor-today', url: () => 'https://www.congress.gov/rss/senate-floor-today.xml', kind: 'floor_today' },
  {
    // Fetched, logged, and DELIBERATELY NOT turned into updates. "Most viewed
    // on congress.gov this week" is a popularity signal, not a schedule, and
    // no honest update class fits it: filing it as `scheduled` would claim a
    // floor date the record does not support (v2 spec §9.5). It is still
    // fetched because its overlap with a moment's vehicles is worth seeing in
    // the run log — and because that overlap is the signal a curator uses when
    // deciding whether a moment should open at all.
    label: 'most-viewed-bills',
    url: () => 'https://www.congress.gov/rss/most-viewed-bills.xml',
    kind: 'observability',
  },
  {
    label: 'house-bills-this-week',
    url: () => {
      const monday = mondayOfWeekET(now);
      return `https://docs.house.gov/billsthisweek/${monday}/${monday}.xml`;
    },
    kind: 'floor_schedule',
    okOn404: true, // no session scheduled this week — a clean no-op, not an error
  },
];

async function fetchTier0(src) {
  const res = await fetch(src.url(), {
    signal: AbortSignal.timeout(20_000),
    headers: { 'User-Agent': TIER0_USER_AGENT },
  });
  if (res.status === 404 && src.okOn404) return null;
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.text();
}

async function collectTier0() {
  const out = [];
  const results = await Promise.allSettled(TIER0_SOURCES.map(fetchTier0));
  const wanted = new Set(vehicleSlugs);

  results.forEach((r, i) => {
    const src = TIER0_SOURCES[i];
    if (r.status !== 'fulfilled') {
      console.error(`  tier-0 ${src.label} FAILED: ${r.reason?.message ?? r.reason}`);
      return;
    }
    const xml = r.value;
    if (xml === null) {
      console.log(`  tier-0 ${src.label}: 404 — no session week, clean no-op`);
      return;
    }

    if (src.kind === 'observability') {
      const hits = extractMostViewedSlugs(xml).filter((s) => wanted.has(s));
      console.log(
        `  tier-0 ${src.label}: ${hits.length} moment vehicle(s) in the weekly top-10 (observability only, never an update)`,
      );
      return;
    }

    if (src.kind === 'floor_today') {
      // floorTodayItems' slug set is pinned equal to extractFloorFeedSlugs by
      // the unit suite; the intersection below makes that agreement load-bearing
      // at runtime too, so a future divergence cannot silently widen selection.
      const feedSlugs = new Set(extractFloorFeedSlugs(xml));
      const items = floorTodayItems(xml).filter((it) => feedSlugs.has(it.slug));
      for (const item of items) {
        if (!wanted.has(item.slug)) continue;
        const refs = [src.url()];
        if (item.link && /^https:\/\//.test(item.link)) refs.push(item.link);
        for (const { momentId, slug } of vehicles) {
          if (slug !== item.slug) continue;
          push(
            out,
            momentId,
            scheduledToCandidate({
              momentId,
              vehicle: slug,
              // The feed's own semantics are "today": it names the bills on
              // that chamber's floor today and carries no per-item date.
              day: todayET,
              actionText: item.description ? `${item.label} — ${item.description}` : item.label,
              actionType: item.feedTitle,
              sourceSystem: `Congress.gov ${src.label} RSS`,
              refs,
              recordedAt: nowISO,
            }),
          );
        }
      }
      console.log(
        `  tier-0 ${src.label}: ${items.length} bill(s) listed, ${items.filter((it) => wanted.has(it.slug)).length} on a moment vehicle`,
      );
      return;
    }

    // floor_schedule — the weekly look-ahead.
    const weekSlugs = new Set(extractBillsThisWeekSlugs(xml));
    const items = floorScheduleItems(xml).filter((it) => weekSlugs.has(it.slug));
    let matched = 0;
    for (const item of items) {
      if (!wanted.has(item.slug)) continue;
      // add-date is the day the House PUT this bill on the week's schedule — a
      // real, dated government act, and the only honest day for a look-ahead
      // listing. Date part only: the stamp carries no timezone offset and is
      // ET-local (see floorScheduleItems).
      const day = item.addDate;
      if (!day || day < retentionFloor || day > todayET) continue;
      matched++;
      for (const { momentId, slug } of vehicles) {
        if (slug !== item.slug) continue;
        push(
          out,
          momentId,
          scheduledToCandidate({
            momentId,
            vehicle: slug,
            day,
            actionText: item.floorText ? `${item.legisNum} — ${item.floorText}` : item.legisNum,
            actionType: item.category,
            sourceSystem: `docs.house.gov floor schedule, week of ${item.weekDate ?? 'unknown'}`,
            refs: [src.url()],
            recordedAt: nowISO,
          }),
        );
      }
    }
    console.log(
      `  tier-0 ${src.label}: ${items.length} scheduled item(s), ${matched} on a moment vehicle inside retention`,
    );
  });

  console.log(`tier-0: ${out.length} scheduled candidate(s)`);
  return out;
}

/* ------------------------------------------------------------------ *
 * 4 · press clusters (nightly only).
 * ------------------------------------------------------------------ */
function collectPressClusters() {
  if (!COVERAGE_BOX_ON) {
    console.log('press clusters: paused while COVERAGE_BOX_ON is false');
    return [];
  }
  if (!existsSync('data/coverage.json') || !existsSync(MEDIA_BIAS_PATH)) {
    console.log('press clusters: coverage or media-bias file missing — skipping');
    return [];
  }
  const coverage = readJSON('data/coverage.json');
  // THE OUTLET FLOOR (owner ruling 2026-09-26): only AllSides-rated outlets —
  // plus the owner's allowlist, on the days each entry is in force — are
  // counted or named. A malformed allowlist fails closed to rated-only,
  // loudly. `today` is this run's clock, so the "N allowlisted" count below
  // and the day every cluster is judged by (its recorded_at) are one day.
  const policy = loadPressOutletPolicy({ readJSON, exists: existsSync, today: todayET });
  for (const p of policy.problems) {
    console.warn(`::warning::press clusters: ${PRESS_ALLOWLIST_PATH} ignored (rated outlets only tonight) — ${p}`);
  }
  const floor = shiftDay(todayET, -PRESS_WINDOW_DAYS);
  const out = [];
  let heldSkips = 0;

  for (const slug of vehicleSlugs) {
    const articles = Array.isArray(coverage[slug]) ? coverage[slug] : [];
    /** @type {Map<string, any[]>} day -> that day's articles */
    const byDay = new Map();
    for (const a of articles) {
      // publishedAt is a bare calendar day in this corpus, and etDay returns a
      // bare day verbatim — so this is the article's own day either way.
      const day = etDay(a?.publishedAt);
      if (!day || day < floor || day > todayET) continue;
      if (!byDay.has(day)) byDay.set(day, []);
      byDay.get(day).push(a);
    }
    for (const [day, group] of byDay) {
      for (const { momentId, slug: s } of vehicles) {
        if (s !== slug) continue;
        // One cluster per vehicle-day, and the first one stands — see
        // pressClusterDaysHeld for why a later night's wider set is not stored.
        if (pressClusterDaysHeld(store?.[momentId]).has(`${slug}|${day}`)) {
          heldSkips++;
          continue;
        }
        push(
          out,
          momentId,
          pressClusterToCandidate({
            momentId,
            vehicle: slug,
            day,
            articles: group,
            policy,
            recordedAt: nowISO,
          }),
        );
      }
    }
  }
  console.log(
    `press clusters: ${out.length} candidate(s) in the last ${PRESS_WINDOW_DAYS} day(s)` +
      ` (rated outlets${policy.allowlistSize ? ` + ${policy.allowlistSize} allowlisted` : ''} only` +
      `${heldSkips ? `; ${heldSkips} vehicle-day(s) already carry a cluster` : ''})`,
  );
  return out;
}

/* ------------------------------------------------------------------ *
 * 5 · decode — ONE batched Haiku call, or none at all.
 * ------------------------------------------------------------------ */

const LAW_BRIEF = `Oravan's editorial law, which your output must obey:
"Truth about the record, attribution about the spin. When the record speaks, we say it plainly — numbers, dates, tallies, text — even when plainness lands harder on one side. Balance is not achieved by blunting facts. When the record is silent — motive, likelihood, what it really means — Oravan's voice stops, and named sources speak or nobody does. Speculation never wears our voice."`;

/**
 * Party counts on recorded votes (2026-09-29, the owner's card l12;
 * lib/party-count-rule.mjs). True only when the rule-3 lint on this tree lets
 * a party count through (PR #363); until then no writer is offered one, and
 * no party figure is put in front of a model.
 */
const PARTY_COUNTS = partyCountsPassLint();

const FRAMING_RULES = `RULES (a line that breaks any of these is discarded and replaced by the raw record):
- State ONLY what the supplied record says. Never add motive, consequence, likelihood, or what it "means".
- NO hedging or forecasting of any kind: no "expected to", "likely to", "could", "might", "set to", "poised to", "on track to"; no "se espera", "probablemente", "podria", "podrian", "estaria", "previsto que", "a punto de". A record claim is stated flatly or not stated.
${partyRule({ figures: 'the "tally_by_party" of that same item', allowed: PARTY_COUNTS })}
- Never use advocacy verbs (fight, resist, stop, save, defend, block) or crisis/attack/scheme framing, in either language.
- Reproduce every tally, roll-call number, vote count and date exactly as the record gives it.
- Each line is ONE sentence, at most 160 characters, plain text, no markdown, sentence case.
- Spanish is natural Latin American Spanish at an 8th-grade reading level, carrying the same facts and the same numbers. Bill numbers stay in their English citation form (H.R. 9770, S.J.Res. 185).
- For a "press_cluster" item there is no government record: say only that the named outlets published coverage of that bill, and NAME at least one of the listed outlets in BOTH languages.
${PRESIDENT_STYLE_RULE}`;

function decodePayload(candidate) {
  const base = { class: candidate.class, bill: billLabel(candidate.vehicle), day: candidate.day };
  if (candidate.class === 'press_cluster') return { ...base, outlets: candidate.source.outlet_names };
  return {
    ...base,
    record_text: candidate.record.action_text,
    action_code: candidate.record.action_code,
    source_system: candidate.record.source_system,
    roll_call: candidate.record.roll_call ?? null,
    // A roll call read from the vote record carries its question, result and
    // tally as the record's own separate fields, so the one-liner never has
    // to parse them back out of the assembled sentence.
    ...(candidate.record.totals
      ? { question: candidate.record.question, result: candidate.record.result, tally: candidate.record.totals }
      : {}),
    // The record's own count by party for this roll call, when the vote file
    // holds it and the lint accepts a party count (PARTY_COUNTS). Looked up,
    // never stored on the update: the update's `record` shape is unchanged.
    ...(PARTY_COUNTS && candidate.record.roll_call ? partyTallyFor(candidate) : {}),
  };
}

/**
 * `{ tally_by_party }` for a vote update whose roll call data/votes.json
 * holds — matched on chamber, roll number, measure AND day, because roll
 * numbers restart every session — or `{}`. Exported for
 * tests/party-count-rule.unit.spec.ts, which passes `rolls`.
 * @param {Record<string, any>} candidate
 * @param {Record<string, any>[]} [rolls] data/votes.json rollCalls
 */
export function partyTallyFor(candidate, rolls = rollCalls) {
  const rc = candidate.record.roll_call;
  const r = (rolls ?? []).find(
    (x) => x?.chamber === rc.chamber && x.roll === rc.number && x.bill === candidate.vehicle && x.date === candidate.day,
  );
  const text = partyTotalsPromptText(r?.totalsByParty);
  return text ? { tally_by_party: text } : {};
}

/**
 * Exported for tests/moment-updates-runner.unit.spec.ts: every exit from this
 * function is a degrade-to-safe path (an outage, unparseable output, a
 * hallucinated index), and a silent regression in any of them would put
 * invented content into the store instead of the government's own sentence.
 * `anthropic` is a parameter precisely so a test can inject a throwing client.
 */
export async function decodeUpdates(anthropic, batch) {
  if (batch.length === 0 || !anthropic) return new Map();

  const items = batch.map((c, i) => `${i}. ${JSON.stringify(decodePayload(c))}`).join('\n');
  let text;
  try {
    const msg = await anthropic.messages.create({
      model: DECODE_MODEL,
      max_tokens: 1500,
      messages: [
        {
          role: 'user',
          content: `You write one-sentence, bilingual descriptions of things the United States Congress has already done, for a nonpartisan civic site.

${LAW_BRIEF}

${FRAMING_RULES}

ITEMS (each is one event; "record_text" is the government's own verbatim text):
${items}

Output STRICT JSON only — an array like [{"i":0,"en":"…","es":"…"}] — no prose, no markdown fences, no other text.`,
        },
      ],
    });
    text = msg.content[0]?.type === 'text' ? msg.content[0].text : '';
  } catch (e) {
    console.error(`decode call failed: ${e.message} — every item falls back to the verbatim record`);
    return new Map();
  }

  try {
    const jsonText = text.trim().replace(/^```json?\s*/i, '').replace(/```\s*$/, '');
    const parsed = JSON.parse(jsonText);
    const out = new Map();
    for (const row of Array.isArray(parsed) ? parsed : []) {
      // Never trust an index the batch did not offer — the newsdesk rule that
      // keeps a hallucinated row out of the pipeline.
      if (!row || typeof row.i !== 'number' || !batch[row.i]) continue;
      if (typeof row.en !== 'string' || typeof row.es !== 'string') continue;
      // "The president" (docs/copy-style.md), before the lint sees the line.
      // A record quote inside “…” is left exactly as the record wrote it.
      out.set(row.i, { en: presidentStyle(row.en.trim(), 'en'), es: presidentStyle(row.es.trim(), 'es') });
    }
    return out;
  } catch (e) {
    console.error(`decode JSON parse failed: ${e.message} — every item falls back to the verbatim record`);
    return new Map();
  }
}

/** Lint one bilingual pair against the gate. Returns failure strings. */
export function lintPair(text, klass, outletNames) {
  const failures = [];
  for (const lang of ['en', 'es']) {
    const value = text?.[lang] ?? '';
    if (!value.trim()) {
      failures.push(`${lang}: empty`);
      continue;
    }
    if (value.length > TEXT_MAX_CHARS) failures.push(`${lang}: ${value.length} chars over the ${TEXT_MAX_CHARS} ceiling`);
    for (const f of lintUpdateText(value, lang, klass, outletNames)) failures.push(`${lang}: ${f}`);
  }
  return failures;
}

/* ------------------------------------------------------------------ *
 * 6 · state summaries — the nightly when the issue moved, and an incremental
 *     run when a roll-call vote landed (planSummaries decides which).
 * ------------------------------------------------------------------ */

/**
 * Why this revision exists — computed HERE from the record, never narrated by
 * the model (see the header).
 *
 * A status KEY change (statusKeyChanges, 2026-09-29) adds NO token here, on
 * purpose. The page prints each token as a reason under "Rewritten because"
 * (lib/moments-ui.ts revisionReasons), and it prints every `status:` token as
 * "a bill on this question moved to a different stage". That is false when
 * only the site's reading changed: H.Con.Res. 86 was adopted on 2026-06-23,
 * and it did not move between the 2026-09-26 revision and the one that
 * replaces it. A token in a new form would print nothing, and
 * tests/moments-ui.unit.spec.ts fails on any shipped token the map does not
 * know; giving it words needs a new reason in lib/moments-ui.ts and
 * messages/*. So a key change falls through to what is true: `updates:+N`
 * when new actions were recorded (a real second-chamber passage arrives as
 * one), otherwise `reanchor:Nd`. The run log names the key change, and the
 * revision's stored `grounded_in.vehicle_status_keys` records it.
 */
function changedBecause(entry, statuses, previous) {
  const reasons = [];
  if (!previous) return ['first-summary'];
  const grounded = previous.grounded_in?.vehicle_statuses ?? {};
  for (const [slug, status] of Object.entries(statuses)) {
    if (grounded[slug] !== status) reasons.push(`status:${slug} ${grounded[slug] ?? 'unknown'}→${status}`);
  }
  const since = Date.parse(previous.generated_at);
  const fresh = liveUpdates(entry.updates).filter((u) => Date.parse(u.recorded_at) > since).length;
  if (fresh > 0) reasons.push(`updates:+${fresh}`);
  if (reasons.length === 0) {
    reasons.push(`reanchor:${Math.max(0, Math.round((now.getTime() - since) / 86_400_000))}d`);
  }
  return reasons;
}

// The model must NEVER see a raw status enum — the first live proof run
// (2026-07-25) leaked "sits at floor_vote status" / "estado floor_vote"
// straight into reader-facing prose in both languages. Feed it the same
// plain-language phrases the UI uses (messages/*.json bills.status.*), per
// language, and the enum never enters the model's vocabulary at all.
// ...but the UI's own phrase for `floor_vote` was "Heading to a vote", which
// is a FORECAST. Instructing the model to reuse UI phrases verbatim then
// published "S.J.Res. 185 and S.J.Res. 172 are heading to a vote" above a
// timeline recording both motions rejected (pre-launch audit, 2026-07-25).
// The summary speaks only about the record, so forward-looking labels are
// rewritten to record-only phrasing HERE, at the boundary, rather than
// hoping the model declines a word we handed it. The lint now also rejects
// these idioms outright, so this is the belt and that is the braces.
//
// KEYED BY THE CLOCKED STATUS KEY, NOT THE RAW ENUM (N12, 2026-08-12). This
// table used to be read with `bill.status` straight out of data/bills.json,
// so every `floor_vote` vehicle was handed "on the floor calendar" in the
// present tense no matter what the record said — and this was the last
// unclocked producer of that phrase after #211 fixed every rendered surface.
// Two different false sentences reached PUBLISHED summary prose because of it,
// both still in data/moment-updates.json on the day this was written:
//
//   "S. 4784 stands on the floor calendar." (2026-08-11) — s-4784-119's last
//   action is a motion to proceed made in the Senate. It has never been placed
//   on a calendar at all.
//   "S. 3172 sits on the Senate floor calendar." (2026-08-09) — a real
//   placement, dated 2026-07-27, i.e. present tense over a placement that
//   had gone quiet.
//
// So the phrase is chosen by `statusKeyFor` (scripts/moment-candidates.mjs,
// the script-side twin of lib/journey.ts's, pinned against it corpus-wide by
// tests/journey.unit.spec.ts) exactly as a page or an embed card chooses a
// label, and it answers all three keys:
//
//   floor_vote        a placement inside the signal window → present tense,
//                     unchanged.
//   floor_vote_stale  the same placement, aged out → past tense, plus the
//                     since-clause that is what makes the demotion honest.
//                     Wording carried from #211's shipped copy (messages/*.json
//                     `journey.nowFloorStale`) minus its chamber select, since
//                     a moment can carry vehicles in both chambers and this
//                     line is per measure, not per chamber.
//   floor_activity    no placement sentence at all → falls through to the UI's
//                     own "Floor activity" / "Actividad en el pleno", which
//                     claims nothing about a calendar. NOT clocked, per #211.
//
// FAIL CLOSED: a vehicle whose record is not in scope (no last action text or
// date reaches this function) resolves to `floor_activity` by the same route —
// the weaker claim, never the calendar one.
const RECORD_ONLY_PHRASE = {
  floor_vote: { en: 'on the floor calendar', es: 'en el calendario del pleno' },
  // The ONE copy lives in the gate (STALE_PLACEMENT_PHRASE) since 2026-09-25:
  // it is an absence claim about one measure ("no floor action on it since"),
  // and the absence lint exempts exactly this string — so the string the
  // prompt hands out and the string the lint forgives can never drift apart.
  // generateStateSummary never hands it to a measure with activity in the
  // window (see activeSlugs there).
  floor_vote_stale: STALE_PLACEMENT_PHRASE,
};

/**
 * The status key one measure is described by: the clock (floor_vote /
 * floor_vote_stale / floor_activity) AND, since 2026-09-29, the passage
 * readings, read off the record exactly as a page reads them.
 *
 * THE PASSAGE READINGS NEED THE BILL. statusKeyFor
 * (scripts/moment-candidates.mjs) reads a `passed_chamber` record two more
 * ways — `adopted` (a concurrent resolution both chambers agreed to in one
 * form) and `passed_both` (the second chamber passed it) — but only when it is
 * handed the bill type and the status basis as its 5th argument. Both call
 * sites here used to call it with four arguments, so the prompt told the model
 * H.Con.Res. 86 "Passed one chamber" after its bill page and chip said
 * "Adopted by both chambers" (#368) and its Big Questions card said "Both
 * chambers have passed it in the same form" (lib/moment-status.mjs). The model
 * copied it: "H. Con. Res. 86 is also listed as Passed one chamber" is in the
 * iran-war-powers revision of 2026-09-26. A record without `billType` (an old
 * caller, a test fixture) keeps `passed_chamber`, exactly as before.
 *
 * @param {string} status  the raw bill status
 * @param {{ lastActionText?: string|null, lastActionDate?: string|null, billType?: string|null, billNumber?: number|string|null, statusBasisText?: string|null }|null|undefined} record
 * @param {number} [nowMs]
 * @returns {string} a `bills.status.*` message key
 */
export function recordStatusKey(status, record, nowMs = now.getTime()) {
  const passage = record?.billType
    ? { bill_type: record.billType, bill_number: record.billNumber ?? null, status_basis_text: record.statusBasisText ?? null }
    : null;
  return statusKeyFor(status, record?.lastActionText ?? null, record?.lastActionDate ?? null, nowMs, passage);
}

/**
 * recordStatusKey for every measure of one question: slug -> status key.
 *
 * STORED on every revision as `grounded_in.vehicle_status_keys` (2026-09-29),
 * next to the raw `vehicle_statuses`, and planSummaries passes it to
 * summaryRefreshReason. So a summary is rewritten when the page's reading of
 * a measure changes even though its raw status does not. That is how the
 * iran-war-powers revision that said H.Con.Res. 86 "Passed one chamber" gets
 * replaced (lib/moment-updates-gate.mjs statusKeyChanges). The key is the one
 * the prompt's phrase is chosen from (phraseFor in generateStateSummary). It
 * is not the phrase: a `floor_vote_stale` measure with activity in the window
 * is handed the `floor_activity` phrase, and storing that would read as a
 * change on every later run.
 *
 * @param {Record<string, string>} statuses  slug -> raw status
 * @param {Record<string, any>} [records]  slug -> the record planSummaries builds
 * @param {number} [nowMs]
 * @returns {Record<string, string>}
 */
export function recordStatusKeys(statuses, records = {}, nowMs = now.getTime()) {
  return Object.fromEntries(
    Object.entries(statuses ?? {}).map(([slug, status]) => [slug, recordStatusKey(status, records?.[slug], nowMs)]),
  );
}

/**
 * The plain-language phrase one measure is described by, in one language.
 *
 * Exported for the unit suite: this is the boundary the whole "no forecast in
 * our voice" doctrine runs through, and the clock on it is the fix N12 exists
 * for. `now` is injectable for the same reason statusKeyFor's is — a test
 * must be able to age a placement without waiting a fortnight.
 *
 * @param {string} status  the raw bill status
 * @param {{ lastActionText?: string|null, lastActionDate?: string|null, billType?: string|null, billNumber?: number|string|null, statusBasisText?: string|null }|null|undefined} record
 * @param {'en'|'es'} lang
 * @param {number} [nowMs]
 * @returns {string}
 */
export function recordStatusPhrase(status, record, lang, nowMs = now.getTime()) {
  const key = recordStatusKey(status, record, nowMs);
  return RECORD_ONLY_PHRASE[key]?.[lang] ?? statusPhrase(key, lang);
}

/**
 * How the record says an action was taken when it was taken WITHOUT a
 * recorded vote: the record's own words, and the phrase the summary uses for
 * them in each language. A voice vote and unanimous consent have no roll call
 * by their nature.
 *
 * WHY (2026-09-29): the penny question's first summary was written and
 * rejected four nights running (runs 36260101319, 36340349799, 36479913682,
 * 36619010910) for absence claims — "no roll call recorded", "No roll call
 * vote was recorded", "no tally", "no recorded", "sin votación", "No se
 * registró", "no hay" — over a record whose only news was H.R. 10167 passing
 * the Senate "without amendment by Unanimous Consent". The model was handed
 * the action sentence and an empty RECORDED VOTES list, and filled the gap by
 * saying what was missing. The absence lint is right to reject that (a voice
 * vote IS a vote); this hands the model what to say instead. The gate is
 * unchanged.
 *
 * NARROWED (2026-09-29, independent check of #412): a line is built only for
 * the chamber's passage of (or agreement to) the measure itself, and only on
 * a question with no roll call on record at all. The first version also fired
 * on "The committee substitute withdrawn by Voice Vote." for S. 4668, a bill
 * with eleven roll calls in the window and passage 77-22 — an invitation to
 * write "passed by voice vote" about a bill that passed by a recorded vote,
 * which no gate would catch.
 */
const WITHOUT_RECORDED_VOTE = [
  { re: /\bby voice vote\b/i, en: 'by voice vote', es: 'por votación a viva voz' },
  { re: /\bby unanimous consent\b/i, en: 'by unanimous consent', es: 'por consentimiento unánime' },
];

/**
 * One prompt line per PASSAGE in the window that the record says was by voice
 * vote or by unanimous consent: the date, the measure, the record's sentence
 * verbatim, and the phrase to use for it. Exported for the unit suite.
 *
 * Three conditions, all required:
 *   1. NO ROLL CALL ON RECORD for the question: `onRecord` (rollCallsOnRecord,
 *      every data/votes.json roll call on its measures at any date — the same
 *      count the roll-call absence exemption reads) is a known, empty list,
 *      and no roll call in `votes` (the window's roll calls, which the
 *      RECORDED VOTES section is built from) is on the measure. Unknown
 *      (null) builds nothing.
 *   2. THE SENTENCE IS THE CHAMBER'S PASSAGE OF THE MEASURE ITSELF, read by
 *      the site's own passage reader (lib/floor-text.mjs passageState, whose
 *      anchored PASSAGE_OPENING takes "Passed House|Senate …", "Passed/agreed
 *      to in House|Senate …" and "Resolution agreed to in House|Senate …").
 *      A withdrawn committee substitute, an amendment, a motion or a
 *      committee discharge gets no line. (passageState also reads "Message on
 *      … action sent to …"; such a sentence never names a voice vote or
 *      unanimous consent, so condition 3 drops it.)
 *   3. The sentence names the mode: "by voice vote" or "by unanimous consent".
 *
 * @param {Record<string, any>[]} recent  the window's updates, newest first
 * @param {{ votes?: Record<string, any>[], onRecord?: string[] | null }} [grounding]
 * @returns {string[]}
 */
export function withoutRecordedVoteLines(recent, { votes = [], onRecord = null } = {}) {
  if (!Array.isArray(onRecord) || onRecord.length > 0) return [];
  const rolled = new Set((votes ?? []).map((r) => r?.bill));
  const lines = [];
  for (const u of recent ?? []) {
    if (!RECORD_BEARING_CLASSES.includes(u?.class)) continue;
    if (!u.vehicle || rolled.has(u.vehicle)) continue;
    const action = u.record?.action_text ?? '';
    const billType = String(u.vehicle).split('-')[0];
    if (!passageState({ bill_type: billType, last_action_text: action }).passedBy) continue;
    const how = WITHOUT_RECORDED_VOTE.find((w) => w.re.test(action));
    if (!how) continue;
    lines.push(`- ${u.day} ${billLabel(u.vehicle)}: "${action}" → EN "${how.en}" / ES "${how.es}"`);
  }
  return lines;
}

/**
 * The rule that goes with withoutRecordedVoteLines, in the prompt's own
 * style. Handed to the model only when there is at least one such line, so
 * every other question's prompt is unchanged. Exported for the unit suite.
 */
export const WITHOUT_RECORDED_VOTE_RULE =
  '- A passage by voice vote or by unanimous consent (listed under PASSED WITHOUT A RECORDED VOTE below) has no roll call by its nature. When the record gives no recorded vote for a measure, say how the record says it passed, with its date, using the phrase given for it: EN "by voice vote" / "by unanimous consent", ES "por votación a viva voz" / "por consentimiento unánime". Say nothing about a tally, a count or a roll call for it, in either language: never "with no tally", "no recorded vote", "no roll call"; never "no hay recuento", "no se registró", "sin votación nominal". A sentence like that is rejected automatically.';

/*
 * A SHORT RECORD MAKES A SHORT SUMMARY (2026-10-01). The prompt asked for 90
 * to 140 words whatever the window held. The penny question's window holds
 * two actions, both on 2026-09-28 (H.R. 10167 discharged from committee and
 * passed by the Senate, by unanimous consent), and two sentences cannot fill
 * 90 words. So the model padded, and the padding was exactly what the
 * absence lint exists to refuse: "The record shows no other action on S. 1525
 * or H.R. 3074", "no other votes", "no muestra". Every nightly from 09-26 to
 * 09-30 paid for a first summary and threw it away, and the page has never
 * shown one. Measured against the real model on 2026-10-01 (throwaway
 * workflow run 36884798035, six calls per prompt, $0.13): the old length
 * line, 3 of 6 rejected; the line below, 6 of 6 accepted at 43 to 49 words,
 * each stating the two actions with their date and nothing else.
 *
 * A window with more than SHORT_RECORD_MAX_ITEMS lines (record updates,
 * press clusters and roll calls together) keeps FULL_LENGTH_RULE, byte for
 * byte, so its prompt is exactly what it was.
 */
export const SHORT_RECORD_MAX_ITEMS = 3;
export const FULL_LENGTH_RULE = '- 90 to 140 words per language. Plain text, no markdown, no headings.';
export const SHORT_RECORD_LENGTH_RULE =
  '- Length follows the record: the record below is short, so the summary is short — 40 to 90 words per language, about one or two sentences for each vote or action. Never pad it with measures that did not move or with what did not happen. Plain text, no markdown, no headings.';

/**
 * The NUMBER lint's rule, told to the model (2026-11-12). Until then the
 * prompt never said it: the lint (lib/moment-updates-gate.mjs, unheldNumbers
 * and numberParityFailure) refused a summary for stating a number the record
 * does not hold, or for a Spanish that states different numbers, and the
 * model had no way to know. It sits in RULES, beside "Reproduce every tally
 * … exactly as given", because that is where the model reads its rules on
 * numbers. It is stricter than the lint on purpose ("does not print": the
 * lint also accepts the Congress number and party figures the prompt leaves
 * out), and it names the instructions' own example tally, which the lint
 * refuses.
 */
export const NUMBER_RULE =
  '- State no number the record below does not print, in digits or in words: every date, tally, roll-call or measure number and count of days you write must appear in the statuses, roll calls or record lines below. The example figures in these rules are not the record. The English and the Spanish state exactly the same numbers in digits: never a number in digits in one language and in words in the other, never a 12-hour time in one and a 24-hour time in the other. A summary that breaks this is rejected automatically.';

/**
 * The sentence a rejected summary was refused for, one per quoted hit in the
 * lint's failure lines (`absence claim "no other action" …`, `forbidden
 * vocabulary "fight" …`), so the run log says what the model wrote. Until
 * 2026-10-01 a rejection logged only the phrase, and five nights of penny
 * rejections could not be read back. Exported for the unit suite.
 *
 * @param {string} text      the rejected summary in one language
 * @param {string[]} failures the lint's failure lines for that language
 * @returns {string[]}
 */
export function refusedSentences(text, failures) {
  const sentences = String(text ?? '').split(/(?<=[.!?])\s+/);
  const out = [];
  for (const f of failures ?? []) {
    const hit = /"([^"]+)"/.exec(String(f))?.[1];
    if (!hit) continue;
    const sentence = sentences.find((x) => x.toLowerCase().includes(hit.toLowerCase()));
    if (!sentence) continue;
    const shown = sentence.length > 240 ? `${sentence.slice(0, 240)}…` : sentence;
    if (!out.includes(shown)) out.push(shown);
  }
  return out;
}

/**
 * Exported for the unit suite: the lint-rejection branch below is the whole of
 * the "there is no fallback for a summary" doctrine, and until now it was a
 * comment with nothing behind it.
 *
 * @param {Record<string, string>} statuses slug -> raw status. UNCHANGED shape
 *   on purpose: it is persisted as `grounded_in.vehicle_statuses` and diffed
 *   by summaryNeedsRefresh, so the clock rides a SEPARATE map rather than
 *   rewriting what a revision says it was grounded in. The key read from each
 *   status and its record is persisted beside it, as
 *   `grounded_in.vehicle_status_keys` (2026-09-29, recordStatusKeys).
 * @param {Record<string, {lastActionText: string|null, lastActionDate: string|null, billType?: string|null, billNumber?: number|string|null, statusBasisText?: string|null}>} [records]
 *   what each status is read against (planSummaries builds it): the clock's
 *   two fields, and the bill type and status basis the passage readings need.
 * @param {Record<string, any>[]} [votes] data/votes.json roll calls on this
 *   moment's vehicles inside the summary window (planSummaries selects them).
 *   They are GROUNDING: printed into the prompt verbatim, persisted as
 *   `grounded_in.roll_calls`, and — with any record event in the window —
 *   they switch the absence lint on.
 * @param {string[] | null} [onRecord] EVERY roll call data/votes.json holds on
 *   these measures at any date (rollCallsOnRecord; planSummaries computes it),
 *   or null when the collector cannot vouch for that count. Persisted as
 *   `grounded_in.roll_calls_on_record` when known; it is the only count the
 *   roll-call absence exemption reads. Omitted → no exemption.
 * @param {{ onRefused?: (reason: string) => void }} [hooks] `onRefused` is
 *   called once, with the failures, when a reply came back and was refused
 *   (a lint failure, not JSON, or no EN/ES pair) — writeSummaries counts it
 *   in `summary_refusals` (SUMMARY_REFUSAL_ALARM_RUNS). Not called when the
 *   call itself fails: that is not a refusal.
 */
export async function generateStateSummary(anthropic, momentId, entry, statuses, contextRefs, records = {}, votes = [], onRecord = null, { onRefused } = {}) {
  const windowFloor = shiftDay(todayET, -SUMMARY_WINDOW_DAYS);
  // Never a row the record no longer holds (withdrawn_on, the nightly re-check).
  const recent = liveUpdates(entry.updates).filter((u) => u.day >= windowFloor).slice(0, 30);

  const recordLines = recent
    .map((u) =>
      u.class === 'press_cluster'
        ? `- ${u.day} [${u.class}] ${billLabel(u.vehicle)}: coverage published by ${(u.source.outlet_names ?? []).join(', ')}`
        : `- ${u.day} [${u.class}] ${billLabel(u.vehicle)}: ${u.record?.action_text ?? ''}`,
    )
    .join('\n');
  const voteLines = (votes ?? []).map((r) => voteGroundingLine(r)).join('\n');

  // Is the record in this window EMPTY? Any record-bearing update (everything
  // but a press cluster) or any roll call says it is not — and then "nothing
  // happened" is a claim the record contradicts, so the prompt forbids it and
  // the absence lint rejects it (lib/moment-updates-gate.mjs).
  const groundedEvents = recent.some((u) => RECORD_BEARING_CLASSES.includes(u.class)) || (votes ?? []).length > 0;
  // A measure with activity in the window is never handed the aged-placement
  // phrase ("… shows no floor action on it since"): the vote record can be
  // ahead of the bill's own last action, and that phrase is an absence claim
  // about the measure. It falls back to the weaker "Floor activity".
  const activeSlugs = new Set([
    ...recent.filter((u) => RECORD_BEARING_CLASSES.includes(u.class)).map((u) => u.vehicle),
    ...(votes ?? []).map((r) => r.bill),
  ]);
  const phraseFor = (slug, status, lang) => {
    const rec = records[slug];
    const key = recordStatusKey(status, rec);
    if (key === 'floor_vote_stale' && activeSlugs.has(slug)) return statusPhrase('floor_activity', lang);
    return recordStatusPhrase(status, rec, lang);
  };
  // The key each phrase above is chosen from, read at the same instant.
  // Stored as grounded_in.vehicle_status_keys (see recordStatusKeys).
  const statusKeys = recordStatusKeys(statuses, records);
  // See RECORD_ONLY_PHRASE above: the phrase per measure is chosen by the same
  // clocked status key every rendered surface routes through.
  const statusLines = Object.entries(statuses)
    .map(([slug, status]) => `- ${billLabel(slug)}: EN "${phraseFor(slug, status, 'en')}" / ES "${phraseFor(slug, status, 'es')}"`)
    .join('\n');
  // The else branch used to read "If nothing has moved recently, say that
  // plainly." — the invitation behind the quiet-week paragraphs of nothing
  // the 2026-09-27 audit measured (SY-28). A question where nothing moved no
  // longer reaches the model at all on a re-anchor or a first summary
  // (planSummaries' record-only path); what is left here is a window whose
  // only news is press coverage, and the rule is the same one: write what
  // is there.
  const nonEmptyRule = groundedEvents
    ? '- The record below is NOT empty: it lists recorded votes and/or actions in this window. State them. Never write that nothing happened or moved, that no votes, tallies, or actions were recorded, that no vote or date has been scheduled, or that anything is unchanged, the same, or where it stood — in either language. A sentence like that is rejected automatically.'
    : '- Write only what the votes, actions and sources below show, each with its date. Do not write sentences about what did not happen, was not reported, or has not changed.';
  // How the record says each passage without a roll call was taken, and the
  // rule that goes with it (see WITHOUT_RECORDED_VOTE). Empty for a question
  // with no such passage: its prompt is exactly what it was.
  const noRollLines = withoutRecordedVoteLines(recent, { votes, onRecord });
  const noRollRule = noRollLines.length ? `\n${WITHOUT_RECORDED_VOTE_RULE}` : '';
  // How long the summary may be (SHORT_RECORD_LENGTH_RULE above): a window
  // of a few lines gets a short summary instead of a padded one.
  const lengthRule = recent.length + (votes ?? []).length <= SHORT_RECORD_MAX_ITEMS ? SHORT_RECORD_LENGTH_RULE : FULL_LENGTH_RULE;
  const noRollSection = noRollLines.length
    ? `\n\nPASSED WITHOUT A RECORDED VOTE, LAST ${SUMMARY_WINDOW_DAYS} DAYS (the record's sentence verbatim → the phrase to use):\n${noRollLines.join('\n')}`
    : '';

  // Institutional grounding: the moment's hand-curated context_refs plus the
  // Congress.gov page for each vehicle. cboCostEstimates ride the bill-DETAIL
  // payload, which data/bills.json does not persist — wire them in here the
  // day the corpus starts carrying them rather than spending a second detail
  // request per vehicle per night for a link.
  const refs = [
    ...new Set([...Object.keys(statuses).map(congressGovUrlForSlug), ...contextRefs.filter((r) => /^https:\/\//.test(r))]),
  ];

  let text;
  try {
    const msg = await anthropic.messages.create({
      model: SUMMARY_MODEL,
      max_tokens: 1400,
      // Sonnet 5.5 runs adaptive thinking when the field is OMITTED; this is a
      // short, fully-grounded rewrite, so unbounded thinking spend would blow
      // the nightly budget for no quality gain. `between_tools` is Sonnet
      // 5.5's no-up-front-thinking setting (`disabled` is a 400 there); with
      // no tools in the request the reply is text only.
      thinking: { type: 'between_tools' },
      messages: [
        {
          role: 'user',
          content: `Write a nonpartisan "Where it stands" summary of one question before Congress, in English and Spanish, for an everyday US resident reading at an 8th-grade level.

${LAW_BRIEF}

RULES:
- Use ONLY the statuses and records below. Never add motive, likelihood, consequence, or what any of it "means".
- NO hedging or forecasting: no "expected to", "likely to", "could", "might", "set to", "poised to", "on track to"; no "se espera", "probablemente", "podria", "podrian", "estaria", "previsto que", "a punto de".
${partyRule({ figures: 'the "by party" figures printed with that roll call under RECORDED VOTES below', allowed: PARTY_COUNTS })}
- Never use advocacy verbs (fight, resist, stop, save, defend, block) or crisis/attack/scheme framing, in either language.
- Reproduce every tally and roll-call number exactly as given.
${NUMBER_RULE}
${lengthRule}
${PRESIDENT_STYLE_RULE}

VOICE — "where it stands", not a log:
- Write only what MOVED: the votes and actions in the record below, each with its date, most important first. Group measures that moved together instead of reciting them one by one.
- The page prints every measure's current status itself, from the record, right above this summary. Do NOT recite it: never write a sentence whose point is a measure's status or label (not "its status is Floor activity", not "H. Con. Res. 86 is also listed as Passed one chamber"). The phrases given per measure below are context; if a sentence about what happened must say where a measure stands, use only the quoted phrase given for it, never a label of your own. NEVER an internal token like "floor_vote" or "passed_chamber" — if you find yourself writing an underscore, rewrite that sentence in plain words.
- Dates as a reader says them: "July 23, 2026" in English, "23 de julio de 2026" in Spanish. Never ISO "2026-07-23" in prose.
- Vote language localized: EN "by a recorded vote of 214 to 208 (Roll no. 282)"; ES "por votacion nominal de 214 a 208 (votacion num. 282)". Never leave "Yeas and Nays" untranslated in Spanish.
- The Spanish is native-quality Spanish with correct accents and diacritics (aprobó, Cámara, comité, votación, últimos) — not a transliteration.
- No meta-commentary about this summary itself (never "this summary reflects…", "as of this record…"). The page already stamps the date.
${nonEmptyRule}${noRollRule}

CURRENT STATUS OF EACH MEASURE:
${statusLines}

RECORDED VOTES, LAST ${SUMMARY_WINDOW_DAYS} DAYS (the chamber's official roll-call record, newest first — question, result, and tally verbatim):
${voteLines || (noRollLines.length ? '- none in this window; see PASSED WITHOUT A RECORDED VOTE below' : '- no roll call recorded on these measures in this window')}

THE RECORD, LAST ${SUMMARY_WINDOW_DAYS} DAYS (newest first):
${recordLines || '- nothing recorded in this window'}${noRollSection}

Output STRICT JSON only — {"en":"…","es":"…"} — no prose, no markdown fences, no other text.`,
        },
      ],
    });
    text = msg.content[0]?.type === 'text' ? msg.content[0].text : '';
  } catch (e) {
    console.error(`  summary ${momentId} call failed: ${e.message}`);
    return null;
  }

  let parsed;
  try {
    parsed = JSON.parse(text.trim().replace(/^```json?\s*/i, '').replace(/```\s*$/, ''));
  } catch (e) {
    console.error(`  summary ${momentId} JSON parse failed: ${e.message}`);
    onRefused?.(`the reply is not JSON: ${e.message}`);
    return null;
  }
  if (typeof parsed?.en !== 'string' || typeof parsed?.es !== 'string') {
    console.error(`  summary ${momentId}: the model returned no EN/ES pair`);
    onRefused?.('the reply has no EN/ES pair');
    return null;
  }
  // "The president" (docs/copy-style.md), applied before the lint so what is
  // linted is exactly what is stored.
  parsed = { en: presidentStyle(parsed.en, 'en'), es: presidentStyle(parsed.es, 'es') };

  const failures = [];
  // Every number from 0 to 435 the text states must be one the prompt
  // printed from the record: its roll calls, its updates, its measures and
  // its window (the NUMBER lint, lib/moment-updates-gate.mjs). The gate
  // rebuilds the same set from grounded_in.roll_calls, grounded_in.update_ids
  // and grounded_in.vehicle_statuses.
  const numbers = numberGrounding({ rollCalls: votes ?? [], updates: recent, vehicles: Object.keys(statuses), windowDays: SUMMARY_WINDOW_DAYS });
  for (const lang of ['en', 'es']) {
    const value = parsed[lang].trim();
    if (!value) failures.push(`${lang}: empty`);
    // `rollCallsOnRecord` is the count this revision is about to store as
    // grounded_in.roll_calls_on_record — the same number the gate re-lints it
    // with. Never the window's count (`votes`): see ROLL_CALL_ABSENCE.
    const rollCallsOnRecord = Array.isArray(onRecord) ? onRecord.length : undefined;
    for (const f of lintRevisionText(value, lang, { groundedEvents, rollCallsOnRecord, numbers })) {
      failures.push(`${lang}: ${f}`);
    }
  }
  // …and the Spanish states the English's numbers, as many times each.
  const parity = numberParityFailure(parsed.en, parsed.es);
  if (parity) failures.push(`es: ${parity}`);
  if (failures.length) {
    // There is no fallback for a summary: a "where it stands" paragraph is
    // Oravan's own voice, and no government sentence can stand in for it. The
    // previous revision simply stands — honest, because it is still grounded
    // in a record nothing here has contradicted.
    const refused = ['en', 'es'].flatMap((lang) =>
      refusedSentences(parsed[lang], failures.filter((f) => f.startsWith(`${lang}: `))).map((x) => `${lang}: "${x}"`),
    );
    console.warn(
      `  summary ${momentId} REJECTED, the previous revision stands: ${failures.join('; ')}${refused.length ? ` — refused sentence(s): ${refused.join(' | ')}` : ''}`,
    );
    onRefused?.(failures.join('; '));
    return null;
  }

  const generatedAt = new Date().toISOString();
  return {
    id: revisionId([momentId, todayET, generatedAt]),
    generated_at: generatedAt,
    as_of_day: todayET,
    text: { en: parsed.en.trim(), es: parsed.es.trim() },
    grounded_in: {
      vehicle_statuses: statuses,
      // The status key each measure was described by (2026-09-29). The next
      // nightly compares the page's current reading against it
      // (summaryRefreshReason).
      vehicle_status_keys: statusKeys,
      update_ids: recent.map((u) => u.id),
      // Always present on a revision this collector writes, even when empty:
      // the field is also the gate's marker that this revision passed the
      // absence lint before it was stored (checkMomentUpdates).
      roll_calls: (votes ?? []).map((r) => r.id),
      // Present only when the collector could vouch for it (see
      // rollCallsOnRecord): the count the gate's roll-call exemption reads.
      ...(Array.isArray(onRecord) ? { roll_calls_on_record: [...onRecord] } : {}),
      refs,
    },
    changed_because: changedBecause(entry, statuses, (entry.summary_revisions ?? []).at(-1) ?? null),
    model: SUMMARY_MODEL,
  };
}

/**
 * An action sentence that names a RECORDED vote, in the record's own
 * vocabulary: the House's "(Roll no. 282)" and "by recorded vote", the
 * Senate's "Yea-Nay Vote. 49 - 50. Record Vote Number: 244." and "(Record
 * Vote No. 234)", and "the Yeas and Nays". A voice vote or unanimous consent
 * never matches. Over-matching ("the yeas and nays were ordered", a vote
 * requested but not yet held) only ever withholds the exemption below.
 */
const NAMES_RECORDED_VOTE = /\b(?:roll(?:[- ]call)?\s+(?:no\.|number\b|votes?\b)|record(?:ed)?\s+votes?\b|yea-nay\s+vote\b|yeas\s+and\s+nays\b)/i;

/**
 * EVERY roll call data/votes.json holds on these measures, at any date — the
 * number the roll-call absence exemption reads (lib/moment-updates-gate.mjs,
 * ROLL_CALL_ABSENCE; the 2026-09-27 audit SY-23) — or null when this
 * collector cannot vouch for it.
 *
 * NOT the summary window's roll calls: "The House passed H.R. 8800 with no
 * recorded vote" is false over House roll 278 (2026-07-22) whether or not
 * roll 278 falls inside the last 14 days.
 *
 * NULL — no exemption — when an action sentence this collector holds for the
 * measures (their retained updates, each bill's last action) names a recorded
 * vote and the vote file holds none on these measures. That is the vote
 * file's own blind spot showing: it starts at its `_meta.floor` (2026-05-27
 * when this was written; 2025-01-03 since the 2026-09-29 back-fill), and a
 * recorded vote before that is not in it. A roll call before the floor
 * that no held sentence mentions stays invisible; that residue is stated in
 * the gate's section note, not hidden.
 *
 * @param {string[]} slugs
 * @param {Record<string, any>[]} rolls  data/votes.json rollCalls
 * @param {Iterable<string | null | undefined>} actionTexts
 * @returns {string[] | null}
 */
export function rollCallsOnRecord(slugs, rolls, actionTexts) {
  const ids = (rolls ?? [])
    .filter((r) => slugs.includes(r?.bill) && typeof r?.id === 'string')
    .map((r) => r.id)
    .sort();
  if (ids.length > 0) return ids;
  for (const t of actionTexts ?? []) {
    if (NAMES_RECORDED_VOTE.test(String(t ?? ''))) return null;
  }
  return ids;
}

/**
 * One roll call as a prompt line: every field verbatim from data/votes.json.
 * The tally is printed the way the record counts it, never pre-phrased. When
 * the lint accepts a party count (PARTY_COUNTS), the record's own count by
 * party follows it, in the same words (lib/party-count-rule.mjs); otherwise
 * the line is exactly what it was before 2026-09-29.
 * @param {Record<string, any>} r
 * @param {{ partyCounts?: boolean }} [opts] tests pass it; the run uses PARTY_COUNTS
 * @returns {string}
 */
export function voteGroundingLine(r, { partyCounts = PARTY_COUNTS } = {}) {
  const t = r?.totals ?? {};
  const chamber = r?.chamber === 'house' ? 'House' : 'Senate';
  const counts = [`Yeas ${t.yea ?? 0}`, `Nays ${t.nay ?? 0}`, `Present ${t.present ?? 0}`, `Not Voting ${t.notVoting ?? 0}`];
  const tie = r?.tieBreaker?.position ? `; tie-breaking vote ${r.tieBreaker.position}` : '';
  const byParty = partyCounts ? partyTotalsPromptText(r?.totalsByParty) : '';
  return `- ${r?.date} · ${chamber} roll call no. ${r?.roll} · ${billLabel(r?.bill)} · question: "${r?.question ?? ''}" · result: "${r?.result ?? ''}" · ${counts.join(', ')}${tie}${byParty ? ` · ${byParty}` : ''}`;
}

/* ------------------------------------------------------------------ *
 * 6a · the record-only revision — when nothing moved, no model call
 *      (2026-09-27, the 2026-09-27 audit SY-28; owner card a5).
 * ------------------------------------------------------------------ */

/**
 * The `model` a record-only revision carries. Not a model: the sentence is a
 * fixed template filled from the record by this script, so it names no model
 * that did not write it. lib/moment-updates.ts isAiSummary reads any token it
 * does not know as AI — the safe direction — until it is taught this one.
 */
// One copy, in the gate, which exempts a revision with this model from part 1
// of its NUMBER lint (a template, not AI text).
export { RECORD_ONLY_MODEL };

/**
 * WHY THIS EXISTS. The nightly re-anchors a question's "Where it stands" every
 * SUMMARY_REANCHOR_DAYS even when nothing moved, and a first summary is
 * written even over an empty window. Both paid a Sonnet call to say nothing:
 * syria-sanctions-repeal s_f3165f0f (2026-09-24, reanchor:7d) ended "There is
 * nothing further to report from the record at this time. The status has not
 * changed since it was last updated."; annual-defense-policy s_230496a4 listed
 * what had NOT been added to the record; the funding question's said named
 * sources had not commented. Paragraphs of nothing, in both languages, and
 * every one an absence claim of exactly the kind the absence lint exists to
 * police.
 *
 * So when the window holds no update and no roll call the last revision was
 * not already grounded in, the page gets ONE sentence built from the record
 * — the date of the newest action on the question's measures — and the status
 * itself is left to the line the page already prints from the record
 * (lib/moment-status.mjs, in the header and on every vehicle card).
 *
 * THE SENTENCE IS A POSITIVE FACT, NOT AN ABSENCE CLAIM: "the latest action …
 * is dated …". It is true by construction (the max last_action_date across the
 * vehicles), it carries none of the absence lint's shapes, and so the gate's
 * re-lint of stored revisions — which runs whenever the grounding holds a
 * record event — cannot redden main over it. Written in both languages here,
 * the same way this pipeline already writes its bilingual fallback lines
 * (scripts/moment-updates-map.mjs fallbackTextFor).
 *
 * @param {string} isoDay  YYYY-MM-DD
 * @param {number} count   how many measures the question holds
 * @returns {{ en: string, es: string }}
 */
export function recordOnlyText(isoDay, count) {
  const at = new Date(`${isoDay}T00:00:00Z`);
  const en = new Intl.DateTimeFormat('en-US', { month: 'long', day: 'numeric', year: 'numeric', timeZone: 'UTC' }).format(at);
  const es = new Intl.DateTimeFormat('es', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' }).format(at);
  return count === 1
    ? {
        en: `The latest action in the official record on this measure is dated ${en}.`,
        es: `La última acción del registro oficial sobre esta medida es del ${es}.`,
      }
    : {
        en: `The latest action in the official record on these measures is dated ${en}.`,
        es: `La última acción del registro oficial sobre estas medidas es del ${es}.`,
      };
}

/**
 * Has anything entered the record since the last revision? False when every
 * update in the summary window and every roll call on the question's measures
 * in that window is one the last revision was already grounded in. With no
 * revision at all, that means the window is empty.
 *
 * A revision written before `grounded_in.roll_calls` existed grounds no roll
 * call, so any roll call in the window counts as new — the model is called,
 * which is the old behaviour.
 *
 * @param {Record<string, any>} entry
 * @param {Record<string, any>[]} votes  roll calls in the window (planSummaries)
 * @param {string} windowFloor  YYYY-MM-DD
 * @returns {boolean}
 */
export function recordMovedSince(entry, votes, windowFloor) {
  const last = (entry?.summary_revisions ?? []).at(-1);
  const groundedUpdates = new Set(last?.grounded_in?.update_ids ?? []);
  const groundedRolls = new Set(last?.grounded_in?.roll_calls ?? []);
  const newUpdate = liveUpdates(entry?.updates).some((u) => String(u?.day) >= windowFloor && !groundedUpdates.has(u?.id));
  const newRoll = (votes ?? []).some((r) => !groundedRolls.has(r?.id));
  return newUpdate || newRoll;
}

/**
 * Build the record-only revision for one planned question, or null when the
 * record holds no dated action to state (then nothing is written, and the
 * previous revision — if any — stands). PURE apart from `generatedAt`'s
 * default.
 *
 * Grounded in the SAME window a model-written revision would have been, so
 * the next nightly's recordMovedSince compares against it correctly — a
 * record-only revision grounded in nothing would make every old update in the
 * window look new, and buy the model call this path exists to avoid.
 *
 * @param {{ momentId: string, entry: Record<string, any>, statuses: Record<string, string>, records: Record<string, { lastActionText?: string | null, lastActionDate?: string | null, billType?: string | null, billNumber?: number | string | null, statusBasisText?: string | null }>, votes: Record<string, any>[], rollCallsOnRecord?: string[] | null, day: string, contextRefs?: string[], generatedAt?: string }} p
 * @returns {Record<string, any> | null}
 */
export function recordOnlyRevision({ momentId, entry, statuses, records, votes, rollCallsOnRecord: onRecord = null, day, contextRefs = [], generatedAt = new Date().toISOString() }) {
  const latest = Object.values(records ?? {})
    .map((r) => /^(\d{4}-\d{2}-\d{2})/.exec(String(r?.lastActionDate ?? ''))?.[1])
    .filter((d) => typeof d === 'string')
    .sort()
    .at(-1);
  if (!latest) return null;
  const text = recordOnlyText(latest, Object.keys(statuses ?? {}).length);
  // The same two lint layers every stored revision passes (and the gate
  // re-runs; part 1 of its NUMBER lint does not apply to this template). A template should never fail them; if an edit to it ever does,
  // nothing is written rather than something the gate would reject.
  for (const lang of /** @type {const} */ (['en', 'es'])) {
    if (lintRevisionText(text[lang], lang).length > 0) return null;
  }
  // …and part 2 of the NUMBER lint, which the gate runs on every revision.
  if (numberParityFailure(text.en, text.es)) return null;
  const windowFloor = shiftDay(day, -SUMMARY_WINDOW_DAYS);
  const recent = liveUpdates(entry?.updates).filter((u) => String(u?.day) >= windowFloor).slice(0, 30);
  const refs = [...new Set([...Object.keys(statuses ?? {}).map(congressGovUrlForSlug), ...contextRefs.filter((r) => /^https:\/\//.test(r))])];
  // The keys are read at the revision's own stamp, so the floor clock agrees
  // with generated_at. An unparseable stamp falls back to the run's clock.
  const generatedMs = Date.parse(generatedAt);
  const statusKeys = recordStatusKeys(statuses, records, Number.isFinite(generatedMs) ? generatedMs : now.getTime());
  return {
    id: revisionId([momentId, day, generatedAt, RECORD_ONLY_MODEL]),
    generated_at: generatedAt,
    as_of_day: day,
    text,
    grounded_in: {
      vehicle_statuses: statuses,
      // The same field a model-written revision stores (generateStateSummary).
      vehicle_status_keys: statusKeys,
      update_ids: recent.map((u) => u.id),
      roll_calls: (votes ?? []).map((r) => r.id),
      // The same shape a model-written revision stores (generateStateSummary).
      ...(Array.isArray(onRecord) ? { roll_calls_on_record: [...onRecord] } : {}),
      refs,
    },
    changed_because: changedBecause(entry, statuses, (entry?.summary_revisions ?? []).at(-1) ?? null),
    model: RECORD_ONLY_MODEL,
  };
}

/**
 * After writeSummaries: A RECORD-ONLY SENTENCE NEVER FALLS BEHIND THE RECORD
 * (2026-11-21). The record-only sentence states one fact, the date of the
 * latest action the record holds on the question's measures. When the record
 * moves, the model is asked for a summary; when that rewrite does not land
 * (refused by the lint, the call failed, the budget was spent, no key), the
 * old sentence used to stand, and it was then false: the penny question's
 * page said "The latest action in the official record on these measures is
 * dated October 14, 2026." from 2026-11-12, when H.R. 10167 was presented to
 * the president, through its signing on 2026-11-20, while the model's
 * replies were refused eight runs in a row (rule 4: a shipped claim that has
 * stopped being true; rule 6).
 *
 * So for every planned question whose CURRENT revision is the record-only
 * template and no longer reads as the template reads against tonight's
 * record, the sentence is restated: no model call, no budget, no attempt
 * spent. A model-written revision is never replaced here (there the previous
 * revision stands, as before), and a question whose model rewrite landed
 * tonight is model-written by now and is skipped.
 *
 * The refusal streak ends with it, exactly as it does when the plan itself
 * chooses the record-only sentence (see writeSummaries): the summary is
 * current again, and the next model call waits for the record to move.
 * Mutates `storeArg`; returns how many it wrote.
 * @param {{ plan: Record<string, any>[], store: Record<string, any>, moments: Record<string, any> }} args
 */
export function writeBehindRecordOnlyFallbacks({ plan, store: storeArg, moments: momentsArg }) {
  let written = 0;
  for (const p of plan ?? []) {
    const entry = storeArg?.[p.momentId];
    const current = (entry?.summary_revisions ?? []).at(-1);
    if (!entry || current?.model !== RECORD_ONLY_MODEL) continue;
    const contextRefs = (momentsArg?.[p.momentId]?.context_refs ?? []).map((r) => r?.url).filter(Boolean);
    const revision = recordOnlyRevision({ momentId: p.momentId, entry, statuses: p.statuses, records: p.records, votes: p.votes, rollCallsOnRecord: p.rollCallsOnRecord, day: p.day, contextRefs });
    // No dated action tonight: nothing true to restate it with.
    if (!revision) continue;
    if (current.text?.en === revision.text.en && current.text?.es === revision.text.es) continue;
    entry.summary_revisions = [...(entry.summary_revisions ?? []), revision].slice(-MAX_REVISIONS);
    delete entry.summary_refusals;
    written++;
    console.log(`  summary ${p.momentId}: ${revision.id} (record-only: the record moved past the sentence on the page and no rewrite landed)`);
  }
  return written;
}

/**
 * After writeSummaries: every question whose current summary is
 * model-written and cites a row the re-check changed after it was written
 * (recheckPendingIds) gets the record-only revision now, in both languages,
 * with no model call. That happens only when the rewrite did not land
 * tonight: a revision that landed was written after the change and clears
 * the condition. Mutates `storeArg`; returns how many it wrote.
 * @param {{ plan: Record<string, any>[], store: Record<string, any>, moments: Record<string, any>, recheckMode?: 'report'|'apply' }} args
 */
export function writeStaleRecheckFallbacks({ plan, store: storeArg, moments: momentsArg, recheckMode = RECHECK_MODE }) {
  let written = 0;
  // The re-check writes nothing in report mode, this included.
  if (recheckMode !== 'apply') return written;
  for (const p of plan ?? []) {
    const entry = storeArg?.[p.momentId];
    if (!entry || recheckPendingIds(entry).length === 0) continue;
    const contextRefs = (momentsArg?.[p.momentId]?.context_refs ?? []).map((r) => r?.url).filter(Boolean);
    const revision = recordOnlyRevision({ momentId: p.momentId, entry, statuses: p.statuses, records: p.records, votes: p.votes, rollCallsOnRecord: p.rollCallsOnRecord, day: p.day, contextRefs });
    if (!revision) {
      console.warn(`::warning::moment-updates: ${p.momentId}'s summary cites a line the record re-check changed and its rewrite did not land, and the record holds no dated action for the record-only sentence; it stands until the next night`);
      continue;
    }
    entry.summary_revisions = [...(entry.summary_revisions ?? []), revision].slice(-MAX_REVISIONS);
    written++;
    console.log(`  summary ${p.momentId}: ${revision.id} (record-only: the re-check changed a cited line and the rewrite did not land)`);
  }
  return written;
}

/* ------------------------------------------------------------------ *
 * 7 · write.
 * ------------------------------------------------------------------ */

/**
 * Serialize, byte-compare, and NEVER restamp _meta.generated_at on a no-op.
 *
 * This is the line that decides whether an hourly cron is a news pipeline or a
 * deploy storm. The comparison serializes with the file's EXISTING
 * generated_at in place, so a run that found nothing produces a byte-identical
 * string and writes nothing at all.
 *
 * `sink` is the only reason this takes a third argument: it runs 24x a day and
 * went untested for exactly one reason — the only way to observe it was to let
 * it overwrite the repo's real data file. The default IS the real write, so
 * production behaviour is unchanged; a test passes a recorder instead and can
 * then assert the thing that matters, which is that a no-op writes NOTHING.
 *
 * @param {Record<string, any>} next the entries, without _meta
 * @param {string|null} previousText the file's current bytes, or null if absent
 * @param {{ path?: string, sink?: (path: string, text: string) => void }} [opts]
 * @returns {boolean} whether anything was written
 */
/**
 * Apply the storage envelopes to every moment in the store, IN EVERY MODE.
 *
 * Exported for one reason: this used to be an inline loop inside main()'s
 * `if (MODE === 'nightly')` block, and "which modes enforce the envelopes" is
 * exactly the kind of fact that cannot be asserted about an inline loop in an
 * unexported async function. It is a wiring bug that only a wiring test can
 * catch, so the wiring became a function. See the call site in main() for the
 * full account of what nightly-only cost.
 *
 * MUTATES `store` — deleting the entry of a retired or removed moment and
 * replacing every other with its pruned self — because that is what the loop
 * it replaced did, and because the caller's next step is to serialize `store`.
 * pruneEntry itself stays pure; this is the one place the mutation lives.
 *
 * `mode` selects ONLY `reserveRevisions`, and it must be 0 on the incremental
 * path: reserving holds a slot open for a revision the run is about to append
 * (the arithmetic fix for the night a moment at MAX_REVISIONS committed 31,
 * one past what check-moment-updates accepts, reddening main after the nightly
 * had already deployed — 2026-08-06). An incremental run appends a revision
 * only on the rare run where a vote lands (since 2026-09-25), so reserving
 * there would evict the oldest surviving revision every hour to make room for
 * nothing; the slice at the append in writeSummaries holds the cap on that
 * path instead.
 *
 * @param {Record<string, any>} store   the parsed store, keyed by moment id
 * @param {Record<string, any>} moments parsed data/moments.json
 * @param {{ now: number|Date|string, mode: 'nightly'|'incremental' }} opts
 * @returns {string[]} the moment ids whose entry was deleted, for the log
 */
export function pruneStore(store, moments, { now, mode }) {
  const deleted = [];
  for (const momentId of Object.keys(store)) {
    if (momentId === '_meta') continue;
    const moment = moments?.[momentId];
    const pruned = pruneEntry(store[momentId], {
      now,
      retired: !moment || moment.status === 'retired',
      reserveRevisions: mode === 'nightly' ? 1 : 0,
    });
    if (pruned === null) {
      /* A retired (or deleted) moment's updates leave the file entirely: git
         history IS the archive, and a second archive nothing renders is dead
         weight (v2 spec §4). Doing this hourly rather than nightly also
         SHORTENS the window in which check-moment-updates fails on a
         stored-retired moment that still carries an entry — that is a
         violation there, not a warning. */
      delete store[momentId];
      deleted.push(momentId);
    } else {
      store[momentId] = pruned;
    }
  }
  return deleted;
}

/* The default sink is the real write, wrapped rather than passed bare. `fs`'s
   own signature accepts a numeric file descriptor and an options argument this
   contract does not have, so `sink = writeFileSync` made the inferred type of
   the parameter wider than the documented one — and every test passing the
   (path: string, text: string) recorder the JSDoc above describes failed
   `tsc --noEmit` the moment anything else in the same spec imported node:fs.
   The wrapper is the JSDoc contract, executable. Production behaviour is
   byte-identical: this is still writeFileSync(path, text). */
const defaultSink = (/** @type {string} */ p, /** @type {string} */ text) => writeFileSync(p, text);

export function writeIfChanged(next, previousText, { path = UPDATES_PATH, sink = defaultSink } = {}) {
  const priorStamp = previousText ? JSON.parse(previousText)?._meta?.generated_at : null;
  const shaped = (stamp) => `${JSON.stringify({ _meta: { schema: SCHEMA_VERSION, generated_at: stamp }, ...next }, null, 2)}\n`;
  if (previousText !== null && shaped(priorStamp ?? nowISO) === previousText) {
    console.log(`DONE: no change — ${path} left untouched (no restamp, no commit, no deploy)`);
    return false;
  }
  const finalText = shaped(nowISO);
  sink(path, finalText);
  console.log(`DONE: wrote ${path} (${Buffer.byteLength(finalText)} bytes)`);
  return true;
}

/**
 * Attach the final bilingual pair to every admitted candidate, and label it.
 *
 * This is where the editorial law lands on machine text: a decoded line is
 * accepted ONLY if it clears the gate's own lint, and a line that hedges is
 * not repaired and gets no second attempt — the government's own sentence
 * takes its place, labelled `ai: false`. Overflow past the batch cap never saw
 * the model at all and takes the same fallback.
 *
 * Mutates the candidates (they are this run's in-flight objects) and returns
 * the counts the run log prints. Exported because the rejection branch is the
 * one that keeps a forecast out of Oravan's voice, and forecasts have reached
 * production prose here twice.
 */
export function assignUpdateText(batch, overflow, decodedByIndex) {
  let aiCount = 0;
  let fallbackCount = 0;
  for (const [i, c] of batch.entries()) {
    const proposed = decodedByIndex.get(i);
    const failures = proposed ? lintPair(proposed, c.class, c.source?.outlet_names ?? []) : ['no line returned'];
    if (failures.length === 0) {
      c.text = proposed;
      c.ai = true;
      aiCount++;
    } else {
      if (proposed) console.warn(`  decode REJECTED ${c.id} (${c.class} ${c.vehicle} ${c.day}): ${failures.join('; ')}`);
      c.text = fallbackTextFor(c);
      c.ai = false;
      fallbackCount++;
    }
  }
  for (const c of overflow) {
    c.text = fallbackTextFor(c);
    c.ai = false;
    fallbackCount++;
  }
  return { aiCount, fallbackCount };
}

/* ------------------------------------------------------------------ *
 * 5b · what is NEW — by id, by roll call, and by action (2026-09-25).
 * ------------------------------------------------------------------ */

/**
 * The candidates the store does not already hold, in collection order.
 *
 * Three identities, each checked against the stored file AND against what
 * this run already accepted:
 *   1. the id (content hash) — the original rule;
 *   2. the roll call (chamber + number), across days: the vote record and the
 *      /actions endpoint can date one Senate vote on different days, and a
 *      roll number names exactly one event;
 *   3. the "same action" key (lib/moment-updates-gate.mjs sameActionKey): a
 *      Congress.gov row re-worded days later with "(CR S4789)" is not new.
 *      Without this, the re-worded row would be collected every hour, decoded
 *      by a PAID call every hour, and then collapsed by the merge every hour.
 *
 * Pure (reads `storeArg`, mutates nothing). Candidates carry their moment
 * under MOMENT_KEY.
 *
 * @param {Record<string, any>[]} candidates
 * @param {Record<string, any>} storeArg
 * @returns {Record<string, any>[]}
 */
export function freshCandidates(candidates, storeArg) {
  const rollKey = (u) => (u?.record?.roll_call ? identityKey(u) : null);
  const ids = new Set();
  const rolls = new Set();
  const actions = new Set();
  for (const [momentId, entry] of Object.entries(storeArg ?? {})) {
    if (momentId === '_meta') continue;
    for (const u of entry?.updates ?? []) {
      ids.add(u?.id);
      const rk = rollKey(u);
      if (rk) rolls.add(`${momentId}|${rk}`);
      const ak = sameActionKey(u);
      if (ak) actions.add(`${momentId}|${ak}`);
    }
  }
  const out = [];
  for (const c of candidates ?? []) {
    const momentId = c?.[MOMENT_KEY];
    if (ids.has(c.id)) continue;
    const rk = rollKey(c);
    if (rk && rolls.has(`${momentId}|${rk}`)) continue;
    const ak = sameActionKey(c);
    if (ak && actions.has(`${momentId}|${ak}`)) continue;
    ids.add(c.id);
    if (rk) rolls.add(`${momentId}|${rk}`);
    if (ak) actions.add(`${momentId}|${ak}`);
    out.push(c);
  }
  return out;
}

/**
 * Split `candidates` into the ones that would SURVIVE this run's own prune and
 * the ones it would delete again (fix pass, 2026-09-25).
 *
 * THE LOOP THIS CLOSES. freshCandidates diffs against the stored file, so a
 * candidate the prune removes is "new" again on the next run. For the
 * /actions path that needed a vehicle to move; data/votes.json is re-read on
 * EVERY run, so a roll call the HARD_DAY_CEILING envelope trims (a vote-a-rama:
 * more than 12 roll calls on one question's day) came back every hour for the
 * 60-day retention window — into the paid Haiku batch each time, and counted
 * as a landed vote, which opened a Sonnet rewrite of "Where it stands" with
 * nothing new in it. Reproduced with 15 same-day amendment rolls: run 1
 * stores 12, and every later run re-collects the other 3.
 *
 * The test is the prune itself, not a copy of its rules: each candidate is
 * merged into ITS moment's stored updates on its own (dedupeUpdates) and the
 * result pruned (pruneEntry, the run's own clock). Selection there is a fixed
 * order — class priority, then id — so a candidate that loses against what is
 * already stored loses the same way on every run, and dropping it before the
 * decode changes nothing that would have been stored. Candidates are tried one
 * at a time, not together, on purpose: two new rows that crowd each other out
 * are each stored-or-pruned once by the real merge, and the loser then fails
 * this test on the next run against the winner.
 *
 * Pure (reads `storeArg`, mutates nothing).
 *
 * @param {Record<string, any>[]} candidates each tagged with MOMENT_KEY
 * @param {Record<string, any>} storeArg
 * @param {Date|number|string} nowArg
 * @returns {{ kept: Record<string, any>[], dropped: Record<string, any>[] }}
 */
export function survivingCandidates(candidates, storeArg, nowArg) {
  const kept = [];
  const dropped = [];
  for (const c of candidates ?? []) {
    const stored = storeArg?.[c?.[MOMENT_KEY]]?.updates ?? [];
    const trial = pruneEntry({ updates: dedupeUpdates(stored, [c]), summary_revisions: [] }, { now: nowArg });
    if ((trial?.updates ?? []).some((u) => u?.id === c?.id)) kept.push(c);
    else dropped.push(c);
  }
  return { kept, dropped };
}

/**
 * The vehicles a VOTE landed on this run, per question — counted only for a
 * vote row that is still in the store AFTER the prune (fix pass, 2026-09-25).
 * Read before the prune, a row the envelope was about to delete counted as a
 * landing and bought a rewrite over a vote that never reached the file.
 *
 * @param {{ momentId: string, id: string, vehicle: string }[]} merged the vote rows merged this run
 * @param {Record<string, any>} storeArg the store, already pruned
 * @returns {Map<string, Set<string>>} momentId -> vehicle slugs
 */
export function landedVoteVehicles(merged, storeArg) {
  /** @type {Map<string, Set<string>>} */
  const out = new Map();
  for (const { momentId, id, vehicle } of merged ?? []) {
    if (!(storeArg?.[momentId]?.updates ?? []).some((u) => u?.id === id)) continue;
    if (!out.has(momentId)) out.set(momentId, new Set());
    out.get(momentId)?.add(vehicle);
  }
  return out;
}

/**
 * Every "Where it stands" model call already spent on one ET day, across all
 * questions and both modes — the sum of each entry's summary_attempts. The
 * day's remaining budget is MOMENT_SUMMARY_DAILY_CAP minus this.
 * @param {Record<string, any>} storeArg
 * @param {string} day 'YYYY-MM-DD' (ET)
 * @returns {number}
 */
export function summaryCallsOnDay(storeArg, day) {
  let n = 0;
  for (const [momentId, entry] of Object.entries(storeArg ?? {})) {
    if (momentId === '_meta') continue;
    n += summaryAttemptsOnDay(entry, day);
  }
  return n;
}

/* ------------------------------------------------------------------ *
 * 6b · which summaries regenerate this run (Phase 0, 2026-09-25).
 * ------------------------------------------------------------------ */

/**
 * Decide, per live question, whether its "Where it stands" regenerates on
 * this run — and say why not when it does not. PURE: every input is a
 * parameter, so tests/moment-updates-live-votes.unit.spec.ts can drive the
 * whole decision with no filesystem, no network, and no model.
 *
 * NIGHTLY: regenerate when summaryRefreshReason says the
 * issue moved — now with the flap guard (a flap that went A→B→A entirely
 * between two revisions, or a status its own status sentence does not
 * support, is not movement; a status that reverts what the page now says IS,
 * because it is the correction). Since 2026-09-29 it is also handed each
 * measure's status KEY, read now, so a measure the page reads differently
 * while its raw status is unchanged is movement too (statusKeyChanges in
 * lib/moment-updates-gate.mjs; the key is stored on every new revision as
 * `grounded_in.vehicle_status_keys`).
 *
 * RECORD-ONLY (2026-09-27, SY-28): when the nightly's only reason is the
 * re-anchor clock or a first summary, and recordMovedSince says nothing entered
 * the record since the last revision, the entry is `recordOnly` instead of
 * `generate` — writeSummaries writes the one-sentence record-only revision
 * with no model call (recordOnlyRevision).
 *
 * INCREMENTAL (new): regenerate ONLY when a `vote` update landed for that
 * question on THIS run and survived the prune (`landedVotes`), and only while
 * today's ET day has fewer than `intradayCap` of EITHER stored revisions or
 * model calls (entry.summary_attempts, spent by writeSummaries before each
 * call, the nightly's included). Nothing else opens the door intraday — a
 * status change, a scheduled listing, a re-anchor all wait for the nightly
 * exactly as before. A rejected or failed attempt is not retried until the
 * next vote lands or the nightly runs, and it still spends one of the day's
 * slots, so the cap bounds what we pay, not only what the page shows. Every
 * call in both modes also comes out of ONE daily budget across all questions
 * (MOMENT_SUMMARY_DAILY_CAP, enforced by main() through writeSummaries' cap).
 *
 * BOTH MODES: the floor guard defers a question whose vehicle has a floor
 * event today and no roll call on it dated today in the vote data
 * (floorPendingVehicles) — the state in which a summary is most likely to be
 * contradicted within the hour. The vote that lifts the guard is itself a
 * landing, so the deferred question is picked up by the run that sees it.
 * Two limits on it (fix pass, 2026-09-25), because a vote that has landed
 * must reach the page and a scheduled vote can slip for days:
 *   - intraday, only a vehicle a vote landed on can hold the rewrite back. A
 *     SIBLING measure on the floor today is no reason to keep a vote that
 *     already happened off the page; when the sibling's own vote lands, that
 *     is another landing (inside the same caps);
 *   - it never defers a question whose current summary is missing or older
 *     than FLOOR_GUARD_MAX_DEFER_HOURS (36h). The nightly runs at 14:15 UTC
 *     (10:15 ET), before most floor votes, so without this a question whose
 *     vehicle stayed on the floor day after day without a roll call could
 *     skip every nightly; with it, at most one nightly in a row is deferred.
 *
 * @param {{
 *   mode: 'nightly'|'incremental',
 *   moments: Record<string, any>,
 *   store: Record<string, any>,
 *   billBySlug: Map<string, Record<string, any>>,
 *   rollCalls?: Record<string, any>[],
 *   floorSignals?: Record<string, any>|null,
 *   landedVotes?: Map<string, Iterable<string>>,
 *   now: Date|number,
 *   intradayCap?: number,
 *   unsupportedStatus?: (bill: Record<string, any>|undefined) => boolean,
 *   policy?: { tracked: number, ended: ReadonlyArray<{ number: number, ended: string }> },
 *   recheckMode?: 'report'|'apply',
 * }} args
 * @returns {{ momentId: string, generate: boolean, recordOnly?: boolean, reason: string, statuses: Record<string,string>, statusKeys: Record<string,string>, records: Record<string, any>, votes: Record<string, any>[], rollCallsOnRecord: string[] | null, intraday: boolean, day: string }[]}
 */
export function planSummaries({
  mode,
  moments: momentsArg,
  store: storeArg,
  billBySlug: bills,
  rollCalls: rolls = [],
  floorSignals: signals = null,
  landedVotes = new Map(),
  now: nowArg,
  intradayCap = INTRADAY_SUMMARY_CAP,
  unsupportedStatus = statusUnsupported,
  policy = CONGRESS_POLICY,
  recheckMode = RECHECK_MODE,
}) {
  const today = etDay(nowArg);
  const nowMs = nowArg instanceof Date ? nowArg.getTime() : Number(nowArg);
  const windowFloor = shiftDay(today, -SUMMARY_WINDOW_DAYS);
  const plan = [];
  for (const [momentId, moment] of Object.entries(momentsArg ?? {})) {
    if (!moment || moment.status === 'retired') continue;
    const entry = storeArg?.[momentId];
    if (!entry) continue;

    const statuses = {};
    // The record each status is read against — the two halves statusKeyFor
    // needs to tell a live calendar placement from an aged one, and (since
    // 2026-09-29) the bill type and status basis its passage readings need to
    // tell "Passed one chamber" from "Adopted by both chambers" and "Passed
    // both chambers" (see recordStatusKey). Deliberately a SECOND map:
    // `statuses` is persisted verbatim in the revision's grounded_in and
    // diffed by summaryNeedsRefresh, so nothing here may change its shape.
    const records = {};
    for (const v of moment.vehicles ?? []) {
      // A bill of an ENDED Congress grounds no summary and buys no model call
      // (2026-11-12). With the ended list empty this skips nothing; what a
      // Big Question does once its vehicles end is decided per question.
      if (isEndedBill(v.slug, policy)) continue;
      const bill = bills?.get(v.slug);
      if (!bill?.status) continue;
      statuses[v.slug] = bill.status;
      records[v.slug] = {
        lastActionText: bill.last_action_text ?? null,
        lastActionDate: bill.last_action_date ?? null,
        billType: bill.bill_type ?? null,
        billNumber: bill.bill_number ?? null,
        statusBasisText: bill.status_basis_text ?? null,
      };
    }
    const slugs = Object.keys(statuses);
    if (slugs.length === 0) continue;
    // The key each measure's label and prompt phrase are read under, now
    // (2026-09-29). The nightly compares it with the key the current revision
    // was written with, so a reading that changed while the raw status did
    // not still rewrites the summary (statusKeyChanges).
    const statusKeys = recordStatusKeys(statuses, records, nowMs);

    const votes = (rolls ?? [])
      .filter((r) => slugs.includes(r?.bill) && String(r.date) >= windowFloor && String(r.date) <= today)
      .sort((a, b) => (a.date !== b.date ? (a.date < b.date ? 1 : -1) : Number(b.roll) - Number(a.roll)));
    // EVERY roll call on these measures, no date filter — the only count the
    // roll-call absence exemption may read (SY-23; see rollCallsOnRecord).
    // The action sentences it checks for a recorded vote the file lacks: every
    // retained update's record sentence and each bill's last action.
    const actionTexts = [
      ...liveUpdates(entry.updates).map((u) => u?.record?.action_text),
      ...slugs.map((s) => records[s]?.lastActionText),
    ];
    const onRecord = rollCallsOnRecord(slugs, rolls, actionTexts);
    // `day` tells writeSummaries which ET day's attempt slot a call spends.
    const base = { momentId, statuses, statusKeys, records, votes, rollCallsOnRecord: onRecord, intraday: mode !== 'nightly', day: today };

    let why;
    if (mode === 'nightly') {
      const unsupported = new Set(slugs.filter((s) => unsupportedStatus(bills?.get(s))));
      why = summaryRefreshReason(entry, statuses, nowArg, { unsupported, statusKeys });
      // THE RE-CHECK (2026-11-14): a model-written "Where it stands" that
      // cites a row the re-check changed AFTER it was written was written
      // from words the record no longer holds, so it is rewritten from the
      // record as it stands (rule 4), out of the same daily budget as every
      // other summary call. Read off the stored file (recheckPendingIds), not
      // tonight's run: a night whose budget ran out leaves it due, and the
      // next night asks again until a revision written after the change
      // stands. A record-only or hand-authored revision quotes no row.
      if (!why && recheckMode === 'apply') {
        const pending = recheckPendingIds(entry);
        if (pending.length) why = `the record re-check changed ${pending.join(', ')}, which the current summary cites`;
      }
      if (!why) {
        plan.push({ ...base, generate: false, reason: 'nothing moved' });
        continue;
      }
      // NOTHING MOVED, AND THE CLOCK ASKED ANYWAY (2026-09-27, SY-28): a
      // re-anchor, or a first summary over an empty window, with no update
      // and no roll call the last revision was not already grounded in. No
      // model call — the record-only revision (recordOnlyRevision) is written
      // instead, at no cost and outside the daily budget. A status change or
      // a new update is movement and still reaches the model.
      if ((why === 'reanchor' || why === 'first summary') && !recordMovedSince(entry, votes, windowFloor)) {
        plan.push({
          ...base,
          generate: false,
          recordOnly: true,
          reason: `${why}, and nothing entered the record since the last revision — record-only sentence, no model call`,
        });
        continue;
      }
    } else {
      if (!landedVotes.has(momentId)) continue;
      // The cap counts whichever is larger: revisions stored today (the
      // nightly's included) or model calls spent today, successful or
      // rejected (the nightly's included). So it bounds BOTH what the page
      // shows and what we pay.
      const revisions = revisionsOnDay(entry, today);
      const attempts = summaryAttemptsOnDay(entry, today);
      const already = Math.max(revisions, attempts);
      if (already >= intradayCap) {
        plan.push({
          ...base,
          generate: false,
          reason: `a vote landed, but ${today} already has ${revisions} revision(s) and ${attempts} summary attempt(s) (intraday cap ${intradayCap})`,
        });
        continue;
      }
      why = 'a vote landed this run';
    }

    let pending = floorPendingVehicles({ slugs, todayET: today, updates: liveUpdates(entry.updates), rollCalls: rolls, floorSignals: signals });
    // Intraday, only the vehicles a vote landed on can hold it back — never a
    // sibling measure (see the docstring).
    if (mode !== 'nightly') {
      const landedOn = new Set(landedVotes.get(momentId) ?? []);
      pending = pending.filter((p) => landedOn.has(p.slug));
    }
    if (pending.length > 0) {
      const detail = pending.map((p) => `${p.slug} (${p.signals.join(', ')})`).join('; ');
      const lastAt = Date.parse(entry.summary_revisions?.at(-1)?.generated_at ?? '');
      const ageMs = Number.isFinite(lastAt) ? nowMs - lastAt : Number.POSITIVE_INFINITY;
      if (ageMs <= FLOOR_GUARD_MAX_DEFER_HOURS * 3_600_000) {
        plan.push({
          ...base,
          generate: false,
          reason: `deferred — floor live today with no roll call dated today in the vote record: ${detail}`,
        });
        continue;
      }
      const age = Number.isFinite(ageMs) ? `${Math.round(ageMs / 3_600_000)}h old` : 'missing';
      why = `${why}; floor guard NOT applied — the current summary is ${age}, past the ${FLOOR_GUARD_MAX_DEFER_HOURS}h deferral ceiling (${detail})`;
    }
    plan.push({ ...base, generate: true, reason: why });
  }
  return plan;
}

/**
 * Execute a plan: generate, lint, and append — at most `cap` MODEL CALLS this
 * run (successful or not), and ZERO model calls for anything the plan did not
 * mark `generate`. main() passes the day's remaining budget as `cap`
 * (MOMENT_SUMMARY_DAILY_CAP minus summaryCallsOnDay), so the cap is a daily
 * ceiling across every run of the ET day, not a per-run one. Exported so the
 * "no call when capped/deferred" promise is tested, not assumed. Mutates
 * `storeArg` (appends revisions, bumps summary_attempts, counts or clears
 * summary_refusals), like the loop it replaced.
 *
 * @returns {Promise<number>} revisions written
 */
export async function writeSummaries({ plan, store: storeArg, moments: momentsArg, anthropic, cap = SUMMARY_DAILY_CAP }) {
  let written = 0;
  let calls = 0;
  for (const p of plan) {
    if (p.recordOnly) {
      // No model call, no budget, no attempt counter: nothing is paid for.
      // See recordOnlyRevision.
      const entry = storeArg[p.momentId];
      const contextRefs = (momentsArg?.[p.momentId]?.context_refs ?? []).map((r) => r?.url).filter(Boolean);
      const revision = recordOnlyRevision({
        momentId: p.momentId,
        entry,
        statuses: p.statuses,
        records: p.records,
        votes: p.votes,
        rollCallsOnRecord: p.rollCallsOnRecord,
        day: p.day,
        contextRefs,
      });
      if (!revision) {
        console.log(`  summary ${p.momentId}: ${p.reason} — the record holds no dated action to state, nothing written`);
        continue;
      }
      const current = (entry.summary_revisions ?? []).at(-1);
      // Either way the question's summary is current now, so a refusal
      // streak behind it is over (SUMMARY_REFUSAL_ALARM_RUNS).
      delete entry.summary_refusals;
      if (current?.model === RECORD_ONLY_MODEL && current.text?.en === revision.text.en && current.text?.es === revision.text.es) {
        console.log(`  summary ${p.momentId}: ${p.reason} — the current revision already says this, nothing written`);
        continue;
      }
      entry.summary_revisions = [...(entry.summary_revisions ?? []), revision].slice(-MAX_REVISIONS);
      written++;
      console.log(`  summary ${p.momentId}: ${revision.id} (${p.reason}; ${revision.changed_because.join(', ')})`);
      continue;
    }
    if (!p.generate) {
      console.log(`  summary ${p.momentId}: ${p.reason} — not regenerated`);
      continue;
    }
    if (calls >= cap) {
      console.warn(`  summary ${p.momentId}: needs a refresh (${p.reason}) but the ET day's summary budget is spent (${cap} call(s) were left for this run) — a later run`);
      continue;
    }
    if (!anthropic) {
      console.warn(`  summary ${p.momentId}: needs a refresh (${p.reason}) but ANTHROPIC_API_KEY is unset — skipped`);
      continue;
    }
    const entry = storeArg[p.momentId];
    // Counted BEFORE the call, in both modes, so a call that throws or is
    // rejected still spends its slot: the per-question intraday cap and the
    // daily budget bound model calls, not successes (summaryAttemptsOnDay).
    entry.summary_attempts = { day: p.day, count: summaryAttemptsOnDay(entry, p.day) + 1 };
    calls++;
    const contextRefs = (momentsArg?.[p.momentId]?.context_refs ?? []).map((r) => r?.url).filter(Boolean);
    /** @type {string | null} */
    let refusal = null;
    const revision = await generateStateSummary(anthropic, p.momentId, entry, p.statuses, contextRefs, p.records, p.votes, p.rollCallsOnRecord, {
      onRefused: (reason) => {
        refusal = reason;
      },
    });
    if (!revision) {
      // A reply came back and was refused: count it, and from the
      // SUMMARY_REFUSAL_ALARM_RUNS-th in a row say so where the run's
      // annotations show it. A call that failed before any reply is not
      // counted (see summary_refusals in lib/moment-updates-gate.mjs).
      if (refusal !== null) {
        entry.summary_refusals = nextSummaryRefusals(entry, p.day, refusal);
        const warning = summaryRefusalWarning(p.momentId, entry.summary_refusals);
        if (warning) console.log(warning);
      }
      continue;
    }
    delete entry.summary_refusals;
    // Belt and braces. On the nightly the prune's reserveRevisions holds the
    // slot this append needs; on an incremental run the prune reserves
    // nothing (reserving would evict a revision every hour for nothing), so
    // THIS slice is what holds MAX_REVISIONS there — it is the only line that
    // grows the array.
    entry.summary_revisions = [...(entry.summary_revisions ?? []), revision].slice(-MAX_REVISIONS);
    written++;
    console.log(
      `  summary ${p.momentId}: ${revision.id} (${p.reason}; ${revision.changed_because.join(', ')}; ${p.votes.length} roll call(s) in grounding)`,
    );
  }
  return written;
}

/* ------------------------------------------------------------------ *
 * main
 * ------------------------------------------------------------------ */

async function main() {
  console.log(`moment-updates: mode=${MODE}, ET day ${todayET}`);
  loadRunState();

  const candidates = [];
  candidates.push(...collectStatusChanges());
  candidates.push(...(await collectVehicleActions()));
  // AFTER the /actions path: see collectRollCalls for why the order matters.
  candidates.push(...collectRollCalls());
  candidates.push(...(await collectTier0()));
  if (MODE === 'nightly') candidates.push(...collectPressClusters());

  // One event seen from two angles (the bills.json diff and the actions
  // endpoint) must render once, not twice — the action is the richer record.
  const afterSuppression = suppressRedundantStatusChanges(candidates);

  const unstored = freshCandidates(afterSuppression, store);
  // A candidate this run's own prune would delete is not collected at all —
  // not decoded, not counted against the day's event room, never a landing.
  // See survivingCandidates for the loop this closes.
  const { kept: fresh, dropped: wouldPrune } = survivingCandidates(unstored, store, now);
  for (const c of wouldPrune) {
    console.log(`  not collected: ${c.id} (${c.class} ${c.vehicle} ${c.day}) — the storage envelope would prune it on this run's own prune`);
  }
  console.log(
    `${candidates.length} candidate(s) collected, ${unstored.length} not already stored, ${fresh.length} that would survive the prune`,
  );

  // Daily event ceiling, counted off the STORED file's recorded_at (§6) — no new
  // Actions cache has to exist for it to hold across runs.
  const recordedToday = dailyEventCount(store, todayUTC);
  const dailyRoom = Math.max(0, DAILY_EVENTS - recordedToday);
  if (fresh.length > dailyRoom) {
    console.warn(
      `daily ceiling: ${recordedToday} event(s) already recorded on ${todayUTC}; admitting ${dailyRoom} of ${fresh.length} — the rest re-collect on the next run`,
    );
  }
  const admitted = fresh.slice(0, dailyRoom);

  const anthropic = process.env.ANTHROPIC_API_KEY ? new Anthropic({ maxRetries: 8 }) : null;
  if (!anthropic) console.warn('ANTHROPIC_API_KEY unset — every update carries the verbatim record with ai:false');

  const batch = admitted.slice(0, BATCH_CAP);
  const overflow = admitted.slice(BATCH_CAP);
  if (overflow.length) {
    console.warn(
      `batch cap: ${overflow.length} event(s) past MOMENT_UPDATE_BATCH_CAP=${BATCH_CAP} are STORED with the verbatim record — never dropped, because the store keeps every qualified event (§3)`,
    );
  }
  const decodedByIndex = await decodeUpdates(anthropic, batch);
  console.log(
    `decode: ${batch.length} event(s) batched${batch.length ? '' : ' (skipped — empty batch, zero API calls)'}, ${decodedByIndex.size} line(s) returned`,
  );

  const { aiCount, fallbackCount } = assignUpdateText(batch, overflow, decodedByIndex);
  console.log(`text: ${aiCount} AI-decoded, ${fallbackCount} verbatim-record fallback`);

  // A fallback can itself fail the lint: the speculation layer is NOT
  // quote-exempt, so a record sentence carrying a forecast construction has
  // nowhere left to go. Drop it loudly rather than redden CI on a nightly
  // commit — the event is still one tap away on Congress.gov, and the day's
  // honest overflow line links there.
  const storable = admitted.filter((c) => {
    const failures = lintPair(c.text, c.class, c.source?.outlet_names ?? []);
    if (failures.length === 0) return true;
    console.error(
      `  DROPPED ${c.id} (${c.class} ${c.vehicle} ${c.day}) — even the verbatim record fails the lint: ${failures.join('; ')}`,
    );
    return false;
  });

  // ---- merge ----
  const touched = new Set();
  // Every vote row merged this run. Whether it LANDED — the only door an
  // incremental run has to a "Where it stands" rewrite (planSummaries) — is
  // decided after the prune below, off what is still in the store: a vote the
  // dedupe folded away or the envelope trimmed never counts (landedVoteVehicles).
  const mergedVotes = [];
  for (const c of storable) {
    const momentId = c[MOMENT_KEY];
    delete c[MOMENT_KEY];
    if (!store[momentId]) store[momentId] = { updates: [], summary_revisions: [] };
    store[momentId].updates = dedupeUpdates(store[momentId].updates ?? [], [c]);
    touched.add(momentId);
    if (c.class === 'vote') mergedVotes.push({ momentId, id: c.id, vehicle: c.vehicle });
  }
  console.log(`merge: ${storable.length} update(s) into ${touched.size} moment(s), ${mergedVotes.length} of them vote(s)`);

  /* ---- prune: EVERY MODE, and that is the fix ----------------------------
   *
   * THE ENVELOPES HELD ON 1 WRITE IN 25. This loop lived inside the
   * `if (MODE === 'nightly')` block below, one statement further down, so
   * pruneEntry — which enforces HARD_DAY_CEILING (12 updates per moment-day),
   * MAX_UPDATES_PER_MOMENT (200), the retention window, the correction/
   * revision referential-integrity rewrite, and the retired-moment deletion —
   * ran on the nightly run only. The hourly newsdesk workflow runs this same
   * script with MOMENT_UPDATES_MODE=incremental (cron '7 * * * *') and
   * `git add data/` COMMITS AND DEPLOYS data/moment-updates.json exactly as
   * the nightly does. So on 24 of the day's 25 writes the storage envelopes
   * were not enforced at all, on the path that publishes.
   *
   * WHAT THAT ACTUALLY BREAKS, which is worse than an oversized file. A
   * multi-vehicle moment on a busy day — iran-war-powers carries four
   * vehicles — can cross 12 updates in one moment-day through increments
   * alone, and `> HARD_DAY_CEILING` is a VIOLATION in
   * scripts/check-moment-updates.mjs, not a warning. That gate is a required
   * step on every PR and every push to main. The incremental run would commit
   * and deploy the file, and the NEXT nightly (and every unrelated PR in
   * between) would go red against data already in production — a scheduled,
   * self-inflicted CI outage with no code change to blame it on. That is the
   * same failure lib/moment-updates-gate.mjs's own REFERENTIAL INTEGRITY note
   * describes, reached by a different door.
   *
   * WHY IT WAS NIGHTLY-ONLY: nothing found in code, comment, or spec says it
   * had to be. It reads as incidental — the prune was written where the
   * summary loop needed it (immediately before, see the ordering note below)
   * and inherited that block's mode guard rather than choosing it. Nothing in
   * pruneEntry is nightly-specific: it is pure, it takes `now`, it makes no
   * API call and costs nothing, and an incremental run that trims nothing
   * produces a byte-identical file that writeIfChanged declines to write. The
   * one genuinely mode-specific input is `reserveRevisions`, handled below.
   *
   * THE ORDERING IS STILL LOAD-BEARING — this runs BEFORE the summary loop and
   * must stay there. generateStateSummary builds its prompt from
   * `entry.updates` and grounds the revision in `recent.map(u => u.id)`;
   * pruning afterwards would let the model summarize updates that are about to
   * be deleted and make changedBecause's `updates:+N` a count of events on
   * their way out of the file. Hoisting the loop out of the mode guard keeps
   * that order exactly — prune, then summarize (the nightly always; an
   * incremental run only when a vote landed, since 2026-09-25).
   * --------------------------------------------------------------------- */
  for (const momentId of pruneStore(store, moments, { now, mode: MODE })) {
    console.log(`prune: ${momentId} entry deleted (moment retired or removed)`);
  }

  // ---- the record re-check (nightly): AFTER collection, BEFORE summaries ----
  // See recheckStoredLines. Caught whole: a failure of the re-check alone
  // never costs the night its collection or its summaries.
  let recheckFailed = null;
  if (MODE === 'nightly') {
    const getStore = () => store;
    const setStore = (s) => {
      store = s;
    };
    const recheck = await guardedRecheck(recheckStoredLines, getStore, setStore);
    recheckFailed = recheck.failed;
    // APPLY only: report-only writes nothing, so it has nothing to follow up.
    if (!recheck.failed && recheck.mode === 'apply') {
      // The follow-up gets the same restore-and-report: a throw in it costs
      // the night nothing but its own changes (the comparison's changes it
      // follows up are kept; they were complete before it began).
      const followUp = await guardedRecheck(
        async () => {
          if (recheck.corrected.length) pruneStore(store, moments, { now, mode: MODE });
          await recheckFollowUp(anthropic, recheck);
          return { mode: 'apply' };
        },
        getStore,
        setStore,
        'record re-check follow-up',
      );
      if (followUp.failed) recheckFailed = followUp.failed;
      warnHeld();
    }
  }

  // AFTER the prune: only a vote row that survived it is a landing.
  const landedVotes = landedVoteVehicles(mergedVotes, store);
  console.log(
    `landed: ${landedVotes.size ? [...landedVotes].map(([m, v]) => `${m} (${[...v].join(', ')})`).join('; ') : 'no vote'} after the prune`,
  );

  // ---- summarize: the nightly as before, plus a vote landing intraday ----
  // Both modes now, because a vote that lands at 2pm must not wait until
  // tomorrow's nightly to reach "Where it stands" (the 2026-09-24 failure).
  // planSummaries is pure and says per question what happens and why;
  // writeSummaries makes the calls. Still AFTER the prune, for the reason the
  // prune's own note gives.
  const plan = planSummaries({
    mode: MODE,
    moments,
    store,
    billBySlug,
    rollCalls,
    floorSignals,
    landedVotes,
    now,
  });
  // ONE daily budget for both modes: what the ET day has already spent, read
  // off the stored counters, comes out of MOMENT_SUMMARY_DAILY_CAP.
  const spentToday = summaryCallsOnDay(store, todayET);
  const budget = Math.max(0, SUMMARY_DAILY_CAP - spentToday);
  const summaries = await writeSummaries({ plan, store, moments, anthropic, cap: budget });
  // A model-written summary the re-check made stale must not stand another
  // night when its rewrite did not land (skipped, refused, failed, over
  // budget): the record-only sentence replaces it, no model call (rule 4).
  const fallbacks = writeStaleRecheckFallbacks({ plan, store, moments });
  if (fallbacks) console.log(`summaries: ${fallbacks} record-only revision(s) written where a re-check rewrite did not land`);
  // A record-only sentence states the date of the record's latest action; it
  // must not stand once the record has moved past it and no rewrite landed.
  const restated = writeBehindRecordOnlyFallbacks({ plan, store, moments });
  if (restated) console.log(`summaries: ${restated} record-only sentence(s) restated where the record had moved past them`);
  console.log(
    `summaries: ${summaries} revision(s) written (mode ${MODE}; ${spentToday} call(s) already spent on ${todayET} ET of a daily cap of ${SUMMARY_DAILY_CAP} across all questions; intraday cap ${INTRADAY_SUMMARY_CAP} per question per ET day)`,
  );

  // ---- write ----
  const entries = Object.fromEntries(Object.entries(store).filter(([k]) => k !== '_meta'));
  writeIfChanged(entries, originalText);
  // A refused re-check wrote none of its changes (everything else this run
  // did is written); the step goes red so the night's error is seen.
  // continue-on-error on the workflow step keeps the rest of the night going.
  if (recheckFailed) process.exitCode = 1;
}

/*
 * Run-directly guard, the same shape scripts/moment-candidates.mjs uses and
 * for the same reason: argv[1] is this file when node executes it, and the
 * Playwright CLI when tests/moment-updates-runner.unit.spec.ts imports it.
 * The guard alone would not be enough — every module-scope read of data/ and
 * the Anthropic client moved inside main() too, so a bare import does no I/O.
 *
 * Anchored on the path separator rather than a bare endsWith: this repo also
 * ships scripts/check-moment-updates.mjs, whose filename ENDS WITH this one's,
 * so an unanchored suffix test is a collision waiting to happen.
 *
 * NOT `await main()`, deliberately: a top-level await anywhere in this module
 * makes it un-`require()`-able, and Playwright's transform requires it. The
 * explicit .catch keeps what the old top-level await gave us — the stack on
 * stderr and a non-zero exit — without the top-level await itself.
 */
if (/(^|\/)moment-updates\.mjs$/.test(process.argv[1] ?? '')) {
  main().catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
}
