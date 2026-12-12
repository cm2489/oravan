/**
 * Moment candidates — the read-only shortlist report (spec §7.4,
 * the project records (kept out of this repo)).
 *
 *   node scripts/moment-candidates.mjs                    # ranked markdown
 *   node scripts/moment-candidates.mjs --json             # same run, machine-readable
 *   node scripts/moment-candidates.mjs --now=2026-07-31T12:00:00Z
 *
 * ZERO network, ZERO AI, ZERO writes. Every input is a file already in the
 * repo: data/bills.json, data/coverage.json, data/media-bias.json,
 * data/moments.json, and docs/moment-rejections.json (optional). The report
 * exists to give the owner a shortlist to READ — it is the valve for the
 * surplus the 8-live cap creates, and the boundary printed on every run
 * (STANDING_LINE below) is exactly what separates it from the automated
 * proposal system v1 deliberately never built.
 *
 * THE PRESS BAR — a bill is a candidate when all three hold:
 *   1. its coverage tier is `cross` or `neutral` (never `one_sided`, never
 *      `none`): the same rule the "In the news" lens uses, so partisan-only
 *      attention can't push a bill toward the front door;
 *   2. it is not already a vehicle in ANY data/moments.json entry — any
 *      status, live or retired, because a retired Moment's vehicle is a
 *      question the owner has already answered;
 *   3. its status is not terminal (lib/urgency.mjs TERMINAL_STATUSES): a
 *      signed law can't be un-signed by a phone call.
 *
 * THE RANKING — legislative proximity first (decision of record, 2026-07-31,
 * spec §9 decision 3). Floor-calendar placement, then effectiveUrgency, then
 * cross-spectrum breadth, and article volume STRICTLY last. Volume is the one
 * input an adversary can buy, and it is not even measurable today: stored
 * article counts are truncated by COVERAGE_PER_BILL, so every count printed
 * here is a floor, not a measurement. Proximity is measurable now, costs $0,
 * and cannot be manufactured by amplification.
 *
 * IMPORT-FREE COPIES — this file is .mjs and lib/coverage.ts is TypeScript, so
 * the tier logic is carried here by hand, the same discipline
 * scripts/check-moments.mjs uses for lib/moments-gate.mjs. Each copy names its
 * source of truth below, and tests/moment-candidates.unit.spec.ts pins the
 * copies against the real modules across the entire corpus — a drift makes
 * that test fail, not this report lie.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
// `isSignalFresh` joined the import with N3 (2026-08-11): the status-label
// copy below is clocked now, and it must read the ONE window the site reads —
// a second definition of "still live" is exactly what the .mjs copies exist to
// prevent. lib/urgency.mjs is already this file's dependency for the ranking,
// so this costs nothing new.
import { TERMINAL_STATUSES, effectiveUrgency, isSignalFresh } from '../lib/urgency.mjs';
// THE LADDER, from the one copy — see docketTierOf below for why this is an
// import and the three functions further down are hand-copies.
import { DOCKET_TIERS, docketRung } from '../lib/docket.mjs';
// THE CONVERSATION LAMP's evidence read, likewise from the one copy: the
// C-tier this report ranks on is the same function the news band captions
// with, so a candidate's position here is reproducible from what the site says.
import { conversationEvidence } from '../lib/conversation.mjs';
// THE PASSAGE READERS the status-label copy below reads when it is handed the
// bill (2026-09-29), from the one copy: the same two lib/journey.ts's
// statusKeyFor and the stepper read. lib/docket.mjs above already imports
// this module, so it costs nothing new.
import {
  concurrentAdoptedBy,
  floorPassageRejectedChamber,
  floorReconsiderPendingChamber,
  passageState,
  recordStatus,
  statusBasisText,
} from '../lib/floor-text.mjs';

/** Printed verbatim on every run, in both output modes. The boundary is the feature. */
export const STANDING_LINE =
  'This report never creates, proposes, or drafts a Moment. A Moment is hand-authored in both languages and exists only when the owner merges it.';

/**
 * The per-bill article cap that shaped data/coverage.json at sync time
 * (scripts/sync-coverage.mjs PER_BILL — same env var, same default, so the two
 * read the same number when someone overrides it).
 */
const COVERAGE_PER_BILL = Number(process.env.COVERAGE_PER_BILL ?? 5);

/** The live-Moment cap. Source of truth: lib/moments-gate.mjs (`liveCount > 8`;
 *  raised from 6 by owner ruling 2026-09-24). */
const LIVE_CAP = 8;

/*
 * Paths resolve from the working directory (run this from the repo root, like
 * scripts/hot-bills.mjs and scripts/sync-bills.mjs do) — NOT from
 * `import.meta.url`, which is how scripts/check-moments.mjs does it.
 *
 * The difference is deliberate and load-bearing: the Playwright runner
 * transpiles an imported .mjs to CJS, where `import.meta` cannot be
 * represented — the module dies on import with "exports is not defined in ES
 * module scope", taking the whole spec file with it. Since the point of this
 * file exporting its internals is that tests/moment-candidates.unit.spec.ts
 * can pin the copied coverage logic against lib/coverage.ts, the drift pin
 * wins over path independence.
 */
const path = (p) => join(process.cwd(), p);
const read = (p) => JSON.parse(readFileSync(path(p), 'utf8'));

/* ------------------------------------------------------------------ *
 * Import-free copy #1 — lib/coverage.ts normalizeSource / leanFor /
 * coverageTier. SOURCE OF TRUTH: lib/coverage.ts. Copied faithfully;
 * pinned by tests/moment-candidates.unit.spec.ts against every entry in
 * data/coverage.json. If you change the tier rule, change it there first.
 * ------------------------------------------------------------------ */

/** Reduce an API source to a bare lowercase domain: strip scheme, path, leading "www.". */
export function normalizeSource(source) {
  return (source ?? '')
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/\/.*$/, '')
    .replace(/^www\./, '');
}

/**
 * AllSides lean keyed by bare outlet domain (data/media-bias.json), read on
 * FIRST USE and kept for the rest of the run.
 *
 * LAZY SINCE 2026-09-29, so that importing this file performs no I/O at all.
 * It used to be read at module scope, which made every importer depend on the
 * working directory holding data/media-bias.json — including
 * scripts/newsdesk-match.mjs once it began importing statusKeyFor from here,
 * and through it lib/votes-core.mjs, whose back-fill tests run from a
 * temporary directory. scripts/moment-updates.mjs already relied on "no I/O on
 * import" (its header says so); now it is true. The value and every caller
 * are unchanged: leanFor is the only reader, and it reads the same file from
 * the same working directory.
 * @type {Record<string, string> | null}
 */
let leanByDomain = null;

/** Outlet lean from the AllSides table, or null when the outlet is unrated. */
export function leanFor(source) {
  leanByDomain ??= read('data/media-bias.json').outlets;
  return leanByDomain[normalizeSource(source)] ?? null;
}

/**
 * Classify a bill's coverage by how it spreads across the press:
 * `none` when fewer than two distinct outlets, `cross` when two or more
 * distinct partisan (left/right) leans are present, `one_sided` when exactly
 * one is, `neutral` otherwise.
 *
 * @param {{ source: string, lean: string | null }[]} articles
 */
export function coverageTier(articles) {
  const outlets = new Set(articles.map((a) => normalizeSource(a.source)));
  if (outlets.size < 2) return 'none'; // a single outlet isn't "how it's being covered"
  const partisan = new Set(articles.map((a) => a.lean).filter((l) => l === 'left' || l === 'right'));
  if (partisan.size >= 2) return 'cross';
  if (partisan.size === 1) return 'one_sided';
  return 'neutral';
}

/* ------------------------------------------------------------------ *
 * Import-free copy #2 — the amber gate's placed-on-calendar test.
 * SOURCE OF TRUTH: lib/journey.ts `floorCalendarChamber`.
 * That regex is deliberately stricter than `status === "floor_vote"`
 * (hundreds of bills carry the status; only the ones whose own last
 * action says Congress placed them on a calendar earn the claim), and
 * this report ranks on the same evidence the page is willing to print
 * in amber. Pinned by tests/moment-candidates.unit.spec.ts and, corpus-
 * wide, by tests/journey.unit.spec.ts.
 * ------------------------------------------------------------------ */

/** @param {string | null} actionText @returns {'house' | 'senate' | null} */
export function floorCalendarChamber(actionText) {
  if (!actionText) return null;
  const match = /placed on (?:the )?(senate legislative|union|house|senate)\s+calendar/i.exec(
    actionText
  );
  if (!match) return null;
  return /senate/i.test(match[1]) ? 'senate' : 'house';
}

/* ------------------------------------------------------------------ *
 * Import-free copy #2b — THE STATUS-LABEL GATE.
 * SOURCE OF TRUTH: lib/journey.ts `statusKeyFor` (owner ruling
 * 2026-08-04, Wave B #1; clocked by the N3 ruling, 2026-08-11). Pinned
 * corpus-wide by tests/journey.unit.spec.ts, at a shared injected `now`.
 *
 * WHY A SECOND SCRIPT-SIDE COPY. The corpus derives `floor_vote` looser
 * than the label "On the floor calendar" claims — 23 of 319 carry cloture
 * or rejected-motion texts, not placements — so every surface that PRINTS
 * a status label routes through this key. scripts/moment-draft.mjs did
 * not: it looked `bills.status[c.status]` straight out of messages/*.json,
 * and on 2026-08-09 the record block handed to the drafting model said
 * BOTH "where it stands: On the floor calendar" AND "floor calendar: not
 * on a floor calendar" about s-4668-119 (status floor_vote, last action a
 * cloture motion). The model resolved the contradiction toward the label
 * and the false sentence reached data/moments.json. A prompt is a printing
 * surface; it goes through the same gate as a page.
 * ------------------------------------------------------------------ */

/**
 * The status key a label may be printed under. Three answers for a
 * `floor_vote` bill, clocked since N3 (2026-08-11) — see lib/journey.ts's
 * header for the ruling and the reasoning:
 *
 *   `floor_vote`        the last action says a chamber placed it on a
 *                       calendar AND that placement is inside the signal
 *                       window ("On the floor calendar", present tense).
 *   `floor_vote_stale`  the same placement, aged out of the window
 *                       ("Placed on the calendar"). An undated or
 *                       unparseable date fails closed to this.
 *   `floor_activity`    no placement sentence at all. Not clocked.
 *
 * Every other status passes through untouched. `now` is injectable so the
 * corpus sweep in tests/journey.unit.spec.ts can evaluate this and the TS
 * original at ONE instant.
 *
 * THE PASSAGE READINGS (2026-09-29), only when `record` is given. The TS
 * original takes the whole bill and reads a `passed_chamber` record two more
 * ways: `adopted` (a concurrent resolution both chambers agreed to in one
 * form, lib/floor-text.mjs `concurrentAdoptedBy`) and `passed_both` (the
 * second chamber passed it without amendment, `passageState` 'both'). Both
 * readers need the bill type and the status basis, which the positional
 * arguments do not carry, so this copy reads them only off `record`. Without
 * it a `passed_chamber` record keeps `passed_chamber`, exactly as before.
 * Every script caller passes it (2026-09-29): scripts/moment-updates.mjs
 * (recordStatusKey, for the "Where it stands" prompt), scripts/moment-draft.mjs
 * (groundFor, the draft's record block) and scripts/newsdesk-match.mjs
 * (buildBillIndex, the t3 candidate line). Until then all three told the model
 * H.Con.Res. 86 "passed one chamber"; tests/writers-status-record.unit.spec.ts
 * pins each of them.
 *
 * THE REJECTION READING (2026-09-29): a `floor_vote` record whose own
 * sentence says a chamber voted the measure down on passage or adoption reads
 * `rejected`, before the three floor keys. It is the TS original's
 * `settledDecision(bill)?.kind === 'rejected'`, spelled with the same
 * lib/floor-text.mjs readers the stepper's branch uses: no calendar placement
 * (floorPassageRejectedChamber requires a settled, non-placement sentence), a
 * "Failed of passage" subject, a chamber named, and no motion to reconsider
 * entered. A failed procedural motion keeps `floor_activity`. The status
 * basis is read from `record` when it is given, else the last action text,
 * exactly as statusBasisText reads a bill with no basis.
 *
 * @param {string} status                bill.status
 * @param {string | null} lastActionText bill.last_action_text
 * @param {string | null} lastActionDate bill.last_action_date
 * @param {number} [now]
 * @param {{ bill_type?: string | null, bill_number?: number | string | null, status_basis_text?: string | null } | null} [record]
 *   the bill itself, for the passage readings
 * @returns {string} a `bills.status.*` message key
 */
export function statusKeyFor(status, lastActionText, lastActionDate, now = Date.now(), record = null) {
  // recordStatus, exactly as lib/journey.ts reads it (2026-11-18): a
  // pre-passage status stored over a sentence that says both chambers agreed
  // reads `passed_chamber`. Only when handed the bill, like the passage
  // readings below.
  if (record?.bill_type) {
    // bill_type AND bill_number: "Senate agreed to the House amendment to
    // S. 1051 …" counts only for the bill it names (agreedToOtherChamberAmendment),
    // so without the number the copy read `committee` where lib/journey.ts read
    // `passed_both` (s-1051-119, 2026-12-12).
    status = recordStatus({
      status,
      bill_type: record.bill_type,
      bill_number: record.bill_number ?? null,
      last_action_text: lastActionText,
      status_basis_text: record.status_basis_text ?? null,
    });
  }
  if (status === 'passed_chamber') {
    if (!record?.bill_type) return status;
    const bill = {
      bill_type: String(record.bill_type),
      bill_number: record.bill_number ?? null,
      status,
      last_action_text: lastActionText,
      status_basis_text: record.status_basis_text ?? null,
    };
    if (concurrentAdoptedBy(bill)) return 'adopted';
    // Every stage past the second chamber's vote, as lib/journey.ts
    // recordStatusKey reads it (2026-11-18): 'back' names the chamber that
    // settles the changes, the rest read `passed_both`.
    const { stage, next } = passageState(bill);
    if (stage === 'back') return next === 'senate' ? 'passed_back_senate' : 'passed_back_house';
    return stage === 'first' ? status : 'passed_both';
  }
  if (status !== 'floor_vote') return status;
  const basis = statusBasisText({
    last_action_text: lastActionText,
    status_basis_text: record?.status_basis_text ?? null,
  });
  if (floorPassageRejectedChamber(basis) && !floorReconsiderPendingChamber(basis)) return 'rejected';
  if (!floorCalendarChamber(lastActionText)) return 'floor_activity';
  return isSignalFresh(lastActionDate, now) ? 'floor_vote' : 'floor_vote_stale';
}

/**
 * The bill page's full gate, not just the regex: the calendar sentence earns
 * the claim, the date earns the amber, and the status has to still be
 * floor_vote (a bill that has since passed its chamber is no longer standing
 * on that calendar).
 */
function isOnFloorCalendar(bill) {
  return (
    bill.status === 'floor_vote' &&
    Boolean(bill.last_action_date) &&
    floorCalendarChamber(bill.last_action_text ?? null) !== null
  );
}

/* ------------------------------------------------------------------ *
 * Import-free copy #3 — display citation.
 * SOURCE OF TRUTH: lib/format.ts `formatCitation` / TYPE_LABELS.
 * Display only: a drift here misprints a label, it cannot change what
 * qualifies or how anything ranks.
 * ------------------------------------------------------------------ */
const TYPE_LABELS = {
  hr: 'H.R.',
  s: 'S.',
  hres: 'H.Res.',
  sres: 'S.Res.',
  hjres: 'H.J.Res.',
  sjres: 'S.J.Res.',
  hconres: 'H.Con.Res.',
  sconres: 'S.Con.Res.',
};

export function formatCitation(billType, billNumber) {
  return `${TYPE_LABELS[String(billType).toLowerCase()] ?? String(billType).toUpperCase()} ${billNumber}`;
}

/* ------------------------------------------------------------------ *
 * Ranking
 * ------------------------------------------------------------------ */

/** cross before neutral — the same order lib/coverage.ts's NEWS_TIER_RANK uses. */
const TIER_RANK = { cross: 0, neutral: 1 };

/** c1 before c2 before c0 — the conversation lamp's own order (lib/conversation.mjs). */
const CONVERSATION_TIERS = ['c1', 'c2', 'c0'];

/**
 * The fields the ranking reads. A real candidate carries more (citation,
 * headline, link, dates); the comparator never looks at any of them.
 *
 * @typedef {{ slug: string, docketRank: number, lastActionDate: string | null, conversationRank: number, tier: string, partisanLeans: number, outlets: number, articles: number }} RankInput
 */

/**
 * Proximity first, volume last — unchanged as a principle, sharper as a key.
 *
 * WHAT CHANGED (2026-08-12, the ladder): the first two keys were `floorCalendar`
 * (a boolean — is there a placement sentence) then `effectiveUrgency` (a scalar
 * off status and date). Both are now one key, the docket rung (lib/docket.mjs),
 * read from the SAME module the site ranks with rather than re-derived here.
 * The boolean could not see a chamber's own floor announcement or a ripening
 * cloture motion at all, and the scalar had already been retired everywhere
 * else for tying every busy week into one block.
 *
 * WHAT CHANGED (2026-08-12, the lamp): the C-TIER now sits directly under the
 * docket keys — corroborated conversation (c1: two or more RATED outlets
 * published inside a seven-day window), then congress.gov's own most-viewed
 * list with a second fact beside it (c2), then everything else (c0). It is
 * measured, dated, committed evidence about THIS WEEK, and it belongs above the
 * three keys that follow it because those read data/coverage.json's stored
 * article list — which the nightly sweep refreshes ~600 bills at a time, is
 * capped at COVERAGE_PER_BILL per bill, and carries no window at all. Nothing
 * was removed: coverage tier, cross-spectrum breadth and outlet count still
 * decide among candidates the lamp cannot separate, and article volume is still
 * STRICTLY last, because it is the one input an adversary can buy and every
 * printed count is a floor rather than a measurement.
 *
 * The C-tier cannot manufacture a candidate either — it reorders the set that
 * already cleared the press bar and never adds to it. Slug is the final
 * tiebreak so two otherwise identical candidates never swap places between runs.
 *
 * @param {RankInput} a
 * @param {RankInput} b
 */
export function compareCandidates(a, b) {
  return (
    a.docketRank - b.docketRank ||
    (b.lastActionDate ?? '').localeCompare(a.lastActionDate ?? '') ||
    a.conversationRank - b.conversationRank ||
    (TIER_RANK[a.tier] ?? 9) - (TIER_RANK[b.tier] ?? 9) ||
    b.partisanLeans - a.partisanLeans ||
    b.outlets - a.outlets ||
    b.articles - a.articles ||
    a.slug.localeCompare(b.slug)
  );
}

/** @template {RankInput} T @param {T[]} candidates @returns {T[]} */
export function rankCandidates(candidates) {
  return [...candidates].sort(compareCandidates);
}

/**
 * The bill's rung, from lib/docket.mjs — NOT an import-free copy. The three
 * copies at the top of this file exist because their sources are TypeScript;
 * the ladder is deliberately .mjs so this script, the nightly coverage sweep
 * and the site all read the identical ordering. `floorSignals` is optional and
 * an absent file simply means no bill reaches T0, which is also what a recess
 * looks like.
 *
 * @param {any} bill
 * @param {Record<string, any> | null | undefined} floorSignals
 * @param {number} now
 * @returns {string}
 */
function docketTierOf(bill, floorSignals, now) {
  const slug = `${bill.bill_type}-${bill.bill_number}-${bill.congress_number}`.toLowerCase();
  return docketRung(bill, floorSignals?.[slug] ?? null, { now }).tier;
}

/* ------------------------------------------------------------------ *
 * The report
 * ------------------------------------------------------------------ */

/** Every bill slug named as a vehicle by any Moment, at any status. */
export function vehicleSlugs(moments) {
  const slugs = new Set();
  for (const moment of Object.values(moments ?? {})) {
    for (const vehicle of moment?.vehicles ?? []) {
      if (vehicle?.slug) slugs.add(vehicle.slug);
    }
  }
  return slugs;
}

/**
 * Build the candidate set + the counts that explain it. Pure over its inputs
 * so the unit suite can run it on fixtures.
 *
 * `floorSignals` and `conversation` are both optional and both legitimately
 * absent (a fresh clone, or any run before the first hourly newsdesk write):
 * without them every bill reads `t4`/`c0`, which is also what a recess looks
 * like and changes no ordering.
 *
 * @param {{
 *   bills: any[],
 *   coverage: Record<string, any>,
 *   moments: Record<string, any>,
 *   rejections: any,
 *   floorSignals?: Record<string, any> | null,
 *   conversation?: { slugs?: Record<string, any> } | null,
 *   now: number,
 * }} input
 */
export function buildReport({ bills, coverage, moments, rejections, floorSignals = {}, conversation = null, now }) {
  const vehicles = vehicleSlugs(moments);
  const histogram = { cross: 0, neutral: 0, one_sided: 0, none: 0 };
  const funnel = { covered: 0, tierQualified: 0, alreadyVehicle: 0, terminal: 0 };
  const candidates = [];

  for (const bill of bills) {
    const raw = coverage[bill.full_identifier];
    if (!Array.isArray(raw) || raw.length === 0) continue;
    funnel.covered++;

    const articles = raw.map((a) => ({ ...a, lean: leanFor(a.source) }));
    const tier = coverageTier(articles);
    histogram[tier] = (histogram[tier] ?? 0) + 1;
    if (tier !== 'cross' && tier !== 'neutral') continue;
    funnel.tierQualified++;

    if (vehicles.has(bill.full_identifier)) {
      funnel.alreadyVehicle++;
      continue;
    }
    if (TERMINAL_STATUSES.has(bill.status)) {
      funnel.terminal++;
      continue;
    }

    const outlets = new Set(articles.map((a) => normalizeSource(a.source)));
    const leans = new Set(articles.map((a) => a.lean ?? 'unrated'));
    const partisan = new Set(articles.map((a) => a.lean).filter((l) => l === 'left' || l === 'right'));
    /* THE CONVERSATION LAMP's read on this bill, from the committed evidence
       file — imported from lib/conversation.mjs, never re-derived here, so the
       C-tier a candidate ranks on is byte-identical to the one the news band
       renders. An absent file (a fresh clone, or a run before the first
       newsdesk write) leaves every candidate at c0, which changes no order. */
    const conv = conversationEvidence(conversation?.slugs?.[bill.full_identifier] ?? null, { now });

    // ONE derivation per bill, read twice. `docketTierOf` builds a slug and
    // runs the whole ladder, and this used to be called once for the printed
    // tier and again for its index — same inputs, same answer, twice per
    // candidate. Two reads of one value can also drift if the second call ever
    // takes a different `now`.
    const docketTier = docketTierOf(bill, floorSignals, now);

    candidates.push({
      slug: bill.full_identifier,
      citation: formatCitation(bill.bill_type, bill.bill_number),
      headline: bill.ai_headline ?? bill.short_title ?? bill.title,
      status: bill.status,
      lastActionDate: bill.last_action_date ?? null,
      floorCalendar: isOnFloorCalendar(bill),
      floorChamber: floorCalendarChamber(bill.last_action_text ?? null),
      // The rung and its index, from the one ladder. `docketTier` is printed in
      // the report so the owner can see WHY a candidate ranks where it does;
      // `docketRank` is what the comparator reads.
      docketTier,
      docketRank: DOCKET_TIERS.indexOf(docketTier),
      // The same pairing on the conversation side: the tier is printed, the
      // rank is what the comparator reads.
      conversationTier: conv.tier,
      conversationRank: CONVERSATION_TIERS.indexOf(conv.tier),
      conversationOutlets: conv.ratedOutlets,
      conversationLeans: conv.leanSpread,
      mostViewedWeeks: conv.weeksOnList,
      urgency: effectiveUrgency(bill.status, bill.last_action_date ?? null, now),
      tier,
      outlets: outlets.size,
      leans: [...leans].sort(),
      partisanLeans: partisan.size,
      articles: articles.length,
      url: bill.congress_gov_url ?? null,
    });
  }

  const live = Object.values(moments ?? {}).filter((m) => m?.status === 'live').length;

  return {
    generated: new Date(now).toISOString(),
    standing_line: STANDING_LINE,
    corpus: { bills: bills.length, withCoverage: funnel.covered },
    moments: { live, cap: LIVE_CAP, openSlots: Math.max(0, LIVE_CAP - live) },
    histogram,
    funnel,
    article_count_cap: COVERAGE_PER_BILL,
    candidates: rankCandidates(candidates),
    rejections,
  };
}

/* ------------------------------------------------------------------ *
 * The rejection log — docs/moment-rejections.json, append-only, owner-edited
 * by PR. It lives in docs/ so nothing in the app can ever import it. See
 * docs/moment-rejections.md for the schema and why the file exists.
 * ------------------------------------------------------------------ */

const REJECTION_FIELDS = ['date', 'topic', 'why_no_vehicle', 'evidence', 'revisit_when'];

/**
 * Warn-lint only: a malformed rejection entry is a note the owner should fix,
 * never a reason to withhold the report. Returns warnings; the caller prints
 * them to stderr and carries on.
 */
export function lintRejections(entries) {
  const warnings = [];
  if (entries === null) return warnings; // file absent — the normal state until the first rejection
  if (!Array.isArray(entries)) {
    warnings.push('docs/moment-rejections.json is not a JSON array — nothing to report');
    return warnings;
  }
  entries.forEach((entry, i) => {
    const at = `docs/moment-rejections.json[${i}]`;
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      warnings.push(`${at}: expected an object with {${REJECTION_FIELDS.join(', ')}}`);
      return;
    }
    if (isMetadata(entry)) return; // "_"-prefixed keys are metadata (the data/coverage.json convention)
    for (const field of REJECTION_FIELDS) {
      const value = entry[field];
      if (field === 'evidence') {
        if (!Array.isArray(value)) warnings.push(`${at}.evidence: expected an array of sources`);
        else if (value.length === 0) warnings.push(`${at}.evidence: empty — a rejection is a finding, and a finding cites something`);
        continue;
      }
      if (typeof value !== 'string' || value.trim() === '') {
        warnings.push(`${at}.${field}: missing or empty`);
      }
    }
    if (typeof entry.date === 'string' && !/^\d{4}-\d{2}-\d{2}$/.test(entry.date)) {
      warnings.push(`${at}.date: "${entry.date}" — expected YYYY-MM-DD`);
    }
  });
  return warnings;
}

/** An object whose every key starts with "_" is metadata, not an entry. */
function isMetadata(entry) {
  const keys = Object.keys(entry);
  return keys.length > 0 && keys.every((k) => k.startsWith('_'));
}

/** Entries only — metadata objects dropped. */
export function rejectionEntries(entries) {
  if (!Array.isArray(entries)) return [];
  return entries.filter((e) => e && typeof e === 'object' && !Array.isArray(e) && !isMetadata(e));
}

/* ------------------------------------------------------------------ *
 * Markdown rendering
 * ------------------------------------------------------------------ */

const TIER_LABEL = { cross: 'cross-spectrum', neutral: 'neutral' };

export function renderMarkdown(report) {
  const { corpus, moments, histogram, funnel, candidates } = report;
  const day = report.generated.slice(0, 10);
  const out = [];

  out.push(`# Moment candidates — ${day}`);
  out.push('');
  out.push(`> ${STANDING_LINE}`);
  out.push('');
  out.push(`Run ${report.generated} · corpus ${corpus.bills} bills, ${corpus.withCoverage} with stored coverage.`);
  out.push(
    `Live Moments: **${moments.live} of ${moments.cap}** — ${moments.openSlots} open slot${moments.openSlots === 1 ? '' : 's'}. The cap is the scarcity claim; this report is the valve for the surplus, not a reason to raise it.`
  );
  out.push('');
  out.push('**The press bar** — coverage tier `cross` or `neutral`, never already a vehicle in any Moment (any status), status not terminal (`' + [...TERMINAL_STATUSES].sort().join('`, `') + '`).');
  out.push('');
  out.push('**The ranking** — legislative proximity first: docket rung (`t0` the chamber named it on its own floor schedule · `t1` a vote is ripening in the record · `t2` a dated calendar placement · `t3` it just cleared a gate · `t4` everything else) → most recent action → **conversation tier** (`c1` two or more AllSides-rated outlets published about it in the last 7 days · `c2` congress.gov\'s own most-viewed list carries it, with a second fact beside it · `c0` neither) → tier and cross-spectrum breadth → outlet count. Article count is the LAST tiebreak, and is capped at `COVERAGE_PER_BILL=' + report.article_count_cap + '` — a floor, not a measurement.');
  out.push('');

  out.push('## How the corpus narrows');
  out.push('');
  out.push(`| Stage | Bills |`);
  out.push(`| --- | ---: |`);
  out.push(`| With stored coverage | ${funnel.covered} |`);
  out.push(`| …tier \`cross\` or \`neutral\` | ${funnel.tierQualified} |`);
  out.push(`| …minus bills already a Moment vehicle | −${funnel.alreadyVehicle} |`);
  out.push(`| …minus terminal status | −${funnel.terminal} |`);
  out.push(`| **Candidates** | **${candidates.length}** |`);
  out.push('');
  out.push(
    `Tier histogram (all ${funnel.covered} covered bills): cross ${histogram.cross} · neutral ${histogram.neutral} · one_sided ${histogram.one_sided} · none ${histogram.none}.`
  );
  out.push('');

  const onCalendar = candidates.filter((c) => c.floorCalendar).length;
  out.push(`## Candidates (${candidates.length}${onCalendar ? `, ${onCalendar} on a floor calendar` : ''})`);
  out.push('');
  if (candidates.length === 0) {
    out.push('_No bill clears the press bar today. Absence is a finding: it is reported, not filled._');
    out.push('');
  }
  candidates.forEach((c, i) => {
    const chamber = c.floorChamber === 'senate' ? 'Senate' : 'House';
    const flag = c.floorCalendar ? ` · **on the ${chamber} floor calendar**` : '';
    out.push(`### ${i + 1}. ${c.citation} — \`${c.slug}\`${flag}`);
    out.push(`${c.headline}`);
    out.push('');
    out.push(`- status \`${c.status}\` · rung \`${c.docketTier}\` · last action ${c.lastActionDate ?? 'undated'} · urgency ${c.urgency}`);
    out.push(
      `- coverage ${TIER_LABEL[c.tier] ?? c.tier} · ${c.outlets} outlet${c.outlets === 1 ? '' : 's'} · leans ${c.leans.join(', ')} · ${c.articles} article${c.articles === 1 ? '' : 's'} (capped at ${report.article_count_cap})`
    );
    /* The conversation line is printed only when there IS conversation
       evidence: a `c0` line on every candidate would be noise, and this report
       is read by one person looking for the two or three bills worth a Moment. */
    if (c.conversationTier !== 'c0') {
      const mv = c.mostViewedWeeks > 0 ? ` · most-viewed ${c.mostViewedWeeks} week${c.mostViewedWeeks === 1 ? '' : 's'} running` : '';
      out.push(
        `- conversation \`${c.conversationTier}\` · ${c.conversationOutlets} rated outlet${c.conversationOutlets === 1 ? '' : 's'} in the last 7 days${c.conversationLeans.length ? ` (${c.conversationLeans.join(', ')})` : ''}${mv}`
      );
    }
    if (c.url) out.push(`- ${c.url}`);
    out.push('');
  });

  const rejected = report.rejections.entries;
  /* The heading used to assert "no legislative vehicle" for every entry. That
     became false on 2026-08-05, when the first logged rejection was Senate
     confirmations — where Congress HAS written a vehicle and Oravan simply
     could not represent it. Two different findings live in this file now, and
     only one of them is evidence about Congress; conflating them would corrupt
     the Feb 2027 re-scope read. The heading no longer names a cause, and each
     entry states its own. */
  out.push(`## Previously declined as a Moment: ${rejected.length} topic${rejected.length === 1 ? '' : 's'}`);
  out.push('');
  if (rejected.length === 0) {
    out.push('_None logged yet. `docs/moment-rejections.json` records topics that had real public attention and were declined — most because Congress wrote no vehicle to call about, which is the finding the Feb 2027 re-scope decision turns on. Each entry states its own reason; they are not interchangeable._');
  } else {
    for (const r of rejected) {
      out.push(`- **${r.topic}** — ${r.date}: ${r.why_no_vehicle}`);
      if (Array.isArray(r.evidence) && r.evidence.length) out.push(`  - evidence: ${r.evidence.join(' · ')}`);
      if (r.revisit_when) out.push(`  - revisit when: ${r.revisit_when}`);
    }
  }
  out.push('');
  out.push(`> ${STANDING_LINE}`);
  out.push('');

  return out.join('\n');
}

/* ------------------------------------------------------------------ *
 * CLI
 * ------------------------------------------------------------------ */

function main(argv) {
  const asJson = argv.includes('--json');
  const nowArg = argv.find((a) => a.startsWith('--now='));
  let now = Date.now();
  if (nowArg) {
    const parsed = new Date(nowArg.slice('--now='.length)).getTime();
    if (!Number.isFinite(parsed)) {
      console.error(`moment-candidates: ${nowArg} is not a parseable date`);
      process.exit(2);
    }
    now = parsed;
  }

  const bills = read('data/bills.json');
  const coverage = read('data/coverage.json');
  const moments = read('data/moments.json');
  /* The floor-signal file may legitimately be absent (a fresh clone before the
     first hourly run), and this report must still run: an absent file means no
     bill reaches T0, which is exactly what a recess produces anyway. */
  let floorSignals = {};
  const signalsPath = path('data/floor-signals.json');
  if (existsSync(signalsPath)) {
    try {
      floorSignals = JSON.parse(readFileSync(signalsPath, 'utf8')).signals ?? {};
    } catch (err) {
      console.warn(`::warning::moment-candidates: data/floor-signals.json is not valid JSON (${err.message}) — ranking on the record alone`);
    }
  }

  /* The conversation lamp's evidence file, on the same terms: absent is normal
     (nothing has written it before the first hourly newsdesk run), and an
     absent file leaves every candidate at `c0`, which changes no ordering. */
  let conversation = null;
  const conversationPath = path('data/conversation.json');
  if (existsSync(conversationPath)) {
    try {
      conversation = JSON.parse(readFileSync(conversationPath, 'utf8'));
    } catch (err) {
      console.warn(`::warning::moment-candidates: data/conversation.json is not valid JSON (${err.message}) — ranking without the conversation tier`);
    }
  }

  // docs/moment-rejections.json may not exist yet, and its absence is normal.
  const rejectionsPath = path('docs/moment-rejections.json');
  let rejectionsRaw = null;
  if (existsSync(rejectionsPath)) {
    try {
      rejectionsRaw = JSON.parse(readFileSync(rejectionsPath, 'utf8'));
    } catch (err) {
      console.warn(`::warning::moment-candidates: docs/moment-rejections.json is not valid JSON (${err.message}) — reporting zero rejections`);
    }
  }
  const warnings = lintRejections(rejectionsRaw);
  for (const w of warnings) console.warn(`::warning::moment-candidates: ${w}`);

  const report = buildReport({
    bills,
    coverage,
    moments,
    rejections: { entries: rejectionEntries(rejectionsRaw), warnings },
    floorSignals,
    conversation,
    now,
  });

  // stdout carries the report and nothing else; every warning went to stderr,
  // so `--json | jq` stays parseable however malformed the rejection log is.
  process.stdout.write(asJson ? `${JSON.stringify(report, null, 2)}\n` : `${renderMarkdown(report)}\n`);
}

/*
 * Run-directly guard, written without `import.meta` for the reason given at
 * the top: argv[1] is this file when node executes it, and the Playwright CLI
 * when tests/moment-candidates.unit.spec.ts imports it.
 */
if (process.argv[1]?.endsWith('moment-candidates.mjs')) {
  main(process.argv.slice(2));
}
