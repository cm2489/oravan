/**
 * Roll-call votes: the pure half. Parsers for the three official record
 * shapes, the bill-id resolution, and the gate's judgement over
 * data/votes.json. No I/O, no secrets, no network: scripts/sync-votes.mjs
 * supplies the bytes, scripts/check-votes.mjs supplies the files and the exit
 * code, and tests/votes.unit.spec.ts drives everything here directly. Same
 * split as lib/verify-moment-updates.mjs vs. scripts/check-moment-updates.mjs.
 *
 * WHAT THE FILE IS. For every roll call in either chamber whose vote question
 * references a bill in the corpus (data/bills.json), the record's own
 * question text, result, date, tally and every member's position. Record data
 * only. Nothing here is written by a model, and nothing here says anything the
 * record does not: a position is Yea, Nay, Present or Not voting — the House
 * record's "Aye"/"No" on a recorded vote are counted by the Clerk under the
 * same yea/nay totals, so they are stored as the same two codes. No member's
 * party is stored beside the member; data/legislators.json already carries
 * it and a vote record has no reason to repeat it.
 *
 * THE COUNT BY PARTY (2026-09-29, the owner's card l12: "Show me these. I
 * don't see them."). Each roll call also carries `totalsByParty`, the record's
 * own count of each party's positions, keyed by the party letter the record
 * itself writes (R, D, I; any other letter the record uses is kept as it is):
 *   House (Clerk)       — the <totals-by-party> block, one row per party the
 *                         Clerk names ("Republican", "Democratic",
 *                         "Independent"). The row's letter is the one the
 *                         same record puts on each member (<legislator
 *                         party="R">), and the parse THROWS unless the block
 *                         and the member rows agree, count for count.
 *   House (Congress.gov) — `votePartyTotal`, whose `voteParty` is the letter.
 *                         The roll call's `totals` were always the sum of it.
 *                         Checked the same way as the Clerk's: the members
 *                         reply's own `voteParty` on each row, counted, must
 *                         agree with it count for count. When it does not (or
 *                         a row has no letter), parseHouseApi throws
 *                         VotePartyDisagreement, which is NOT a
 *                         VoteParseError, so scripts/sync-votes.mjs falls back
 *                         to the Clerk's XML: the record the roll call cites
 *                         as its source, with its own check.
 *   Senate              — the LIS XML has no party table, so the count is the
 *                         record's own <party> on each <member>, counted.
 * A party with no member on the roll call (the Clerk lists "Independent" at
 * zero when the House has none) is left out: it counts nothing. The gate pins
 * the per-party counts to add up to `totals`, position by position. Nothing
 * here names a party in words or gives one a colour; that is the page's job,
 * in text only (CLAUDE.md rule 3).
 *
 * SOURCES (verified 2026-09-24):
 *   House, primary  — Congress.gov API `/house-vote/{congress}/{session}`
 *                     (list), `/{roll}` (detail, party totals) and
 *                     `/{roll}/members` (bioguideID + voteCast, all ~433
 *                     members in one page).
 *   House, fallback — clerk.house.gov `evs/{year}/roll{NNN}.xml`, which
 *                     carries the same roll call with `name-id` = bioguide.
 *   House, back-fill — (2026-09-29, keyless) clerk.house.gov
 *                     `evs/{year}/index.asp` for the year's highest roll
 *                     number, then every `roll{NNN}.xml` from 1 up; see
 *                     lib/votes-backfill.mjs.
 *   Senate          — senate.gov `LIS/roll_call_lists/vote_menu_{c}_{s}.xml`
 *                     (the per-session list; the `roll_call_votes/` path for
 *                     the menu 301s to a "not available" page) and
 *                     `LIS/roll_call_votes/vote{c}{s}/vote_{c}_{s}_{NNNNN}.xml`
 *                     per vote. Senators are identified by `lis_member_id`
 *                     only, joined to bioguide through data/legislators.json's
 *                     `lis` field.
 */
import { findCitations } from '../scripts/newsdesk-match.mjs';
import { congressFirstYear, sessionForYear } from './congress.mjs';

export const VOTES_PATH = 'data/votes.json';
export const VOTES_SCHEMA = 1;
/** How far back the FIRST run reaches. After that the floor is fixed in the
 *  file and moves only when `--backfill-from` moves it back (resolveFloor). */
export const LOOKBACK_DAYS = 120;
/** A committed votes file larger than this is a runaway write, not a busy
 *  Congress. Measured: ~130 corpus roll calls were ~0.45 MB (2026-09-28); the
 *  whole 119th Congress to date, back-filled from 2025-01-03, is in the
 *  back-fill PR's description. */
export const VOTES_MAX_BYTES = 6_000_000;

/** Position codes, in the order the record's totals list them. */
export const POSITIONS = /** @type {const} */ (['yea', 'nay', 'present', 'notVoting']);

/** A party letter as the record writes it: "R", "D", "I" — and room for a
 *  letter or two the record may use that this code has not seen. */
export const PARTY_RE = /^[A-Z]{1,3}$/;

/** The Clerk's <totals-by-party> party names → the letter the same record
 *  puts on each member. An unknown name THROWS (parseHouseClerkXml): a party
 *  this table cannot place is a row we must not guess a letter for. */
const CLERK_PARTY_LETTER = { republican: 'R', democratic: 'D', democrat: 'D', independent: 'I' };

const zeroCounts = () => ({ yea: 0, nay: 0, present: 0, notVoting: 0 });

/**
 * The stored form of a count by party: every party that has at least one
 * member on the roll call, in letter order (a stable file diff), each with
 * the four positions in record order. A party the record lists at zero counts
 * nothing and is left out.
 * @param {Record<string, { yea: number, nay: number, present: number, notVoting: number }>} byParty
 */
export function finishPartyTotals(byParty) {
  /** @type {Record<string, { yea: number, nay: number, present: number, notVoting: number }>} */
  const out = {};
  for (const party of Object.keys(byParty).sort()) {
    const c = byParty[party];
    if (POSITIONS.some((p) => c[p] > 0)) out[party] = { yea: c.yea, nay: c.nay, present: c.present, notVoting: c.notVoting };
  }
  return out;
}

/** True when a stored roll call carries its count by party. A roll call
 *  written before 2026-09-29 does not, and scripts/sync-votes.mjs fetches it
 *  again rather than treat it as held. */
export const hasPartyTotals = (r) =>
  !!r && !!r.totalsByParty && typeof r.totalsByParty === 'object' && !Array.isArray(r.totalsByParty) && Object.keys(r.totalsByParty).length > 0;

/** `119-2-309`: congress, session, the highest roll number examined. A date
 *  is NOT a valid cursor here — roll numbers are the record's own sequence. */
export const CURSOR_RE = /^\d{3}-[12]-\d{1,5}$/;
const ISO_SECONDS_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export class VoteParseError extends Error {}

/**
 * The Congress.gov replies disagree with themselves about party: the detail
 * reply's `votePartyTotal` and the members reply's per-row `voteParty` do not
 * count the same, or a member row carries no party letter. Deliberately NOT a
 * VoteParseError. scripts/sync-votes.mjs rethrows a VoteParseError (a shape
 * it cannot read) but falls back to the Clerk's XML on any other error, and
 * the Clerk's XML is the record every House roll call cites as its `source`,
 * so a party count the API cannot vouch for is read from the cited record
 * instead of being stored unchecked.
 */
export class VotePartyDisagreement extends Error {}

/**
 * @typedef {{ roll: import('./types').RollCall, members: Array<{ id: string, name: string, state: string }> }} ParsedRollCall
 */

/**
 * The record's vote cast → our position key. Anything unrecognized THROWS:
 * a novel cast (an impeachment trial's "Guilty", a Speaker election's names)
 * is a roll call we do not know how to state, and a guessed position is worse
 * than a missing roll call.
 */
export function positionOf(cast) {
  const c = String(cast ?? '').trim().toLowerCase();
  if (c === 'yea' || c === 'aye') return 'yea';
  if (c === 'nay' || c === 'no') return 'nay';
  if (c === 'present' || c.startsWith('present,')) return 'present';
  if (c === 'not voting') return 'notVoting';
  throw new VoteParseError(`unrecognized vote cast ${JSON.stringify(cast)}`);
}

export const rollCallId = (chamber, congress, session, roll) =>
  `${chamber === 'house' ? 'h' : 's'}-${congress}-${session}-${roll}`;

// First year of a Congress, and the session a calendar year falls in: one
// copy, in lib/congress.mjs (2026-11-12), re-exported so every importer of
// this module keeps its name.
export { congressFirstYear, sessionForYear };

/**
 * Is progress marker `next` ahead of `prev`? Both are `CONGRESS-SESSION-ROLL`
 * (`_meta.cursor.{house,senate}`), compared CONGRESS FIRST, then session, then
 * roll (2026-11-12, stage 2 of the new-Congress work). scripts/sync-votes.mjs
 * moves a chamber's marker only forward, through this.
 *
 * Before, the comparison read session and roll only. That is the same answer
 * while every marker is of one Congress, and the wrong one across a switch:
 * the 119th's marker '119-2-321' would have stayed "ahead" of every
 * '120-1-N' with N up to 321, so the 120th's first votes would never have
 * moved it. A missing `prev` is always behind. Pure.
 * @param {string} next
 * @param {string | null | undefined} prev
 */
export function cursorIsAhead(next, prev) {
  if (!prev) return true;
  const [nc, ns, nr] = String(next).split('-').map(Number);
  const [pc, ps, pr] = String(prev).split('-').map(Number);
  return nc > pc || (nc === pc && (ns > ps || (ns === ps && nr > pr)));
}

/**
 * The floor a sync run uses — the first date the file claims to cover, which
 * the site prints as "Roll-call votes recorded since {date}".
 *
 *   - No back-fill: the file's own floor, unchanged, forever. A nightly or
 *     intraday run never moves it, in either direction.
 *   - No file yet: LOOKBACK_DAYS before `now` (the first run).
 *   - `backfillFrom` (the `--backfill-from` flag): that date. It must be a
 *     real YYYY-MM-DD inside `congress`'s two calendar years, not in the
 *     future, and never LATER than the file's floor: a back-fill widens the
 *     record. Moving the floor forward would leave the file holding roll
 *     calls before its own floor, which the gate rejects, so it is refused
 *     here with the reason instead.
 *
 * THROWS on a back-fill date it will not use; the script prints the message
 * and writes nothing.
 *
 * @param {{ existingFloor?: string|null, backfillFrom?: string|null, congress: number, now: number }} args
 * @returns {string} YYYY-MM-DD
 */
export function resolveFloor({ existingFloor = null, backfillFrom = null, congress, now }) {
  if (backfillFrom == null) {
    return existingFloor ?? new Date(now - LOOKBACK_DAYS * 86_400_000).toISOString().slice(0, 10);
  }
  const d = String(backfillFrom);
  const parsed = Date.parse(`${d}T00:00:00Z`);
  if (!DATE_RE.test(d) || Number.isNaN(parsed) || new Date(parsed).toISOString().slice(0, 10) !== d) {
    throw new Error(`--backfill-from ${JSON.stringify(backfillFrom)} is not a YYYY-MM-DD date`);
  }
  if (!sessionForYear(congress, Number(d.slice(0, 4)))) {
    throw new Error(`--backfill-from ${d} is outside the ${congress}th Congress (${congressFirstYear(congress)}–${congressFirstYear(congress) + 1})`);
  }
  if (parsed > now) throw new Error(`--backfill-from ${d} is in the future`);
  if (existingFloor && d > existingFloor) {
    throw new Error(`--backfill-from ${d} is after the file's floor ${existingFloor}: a back-fill only moves the floor back`);
  }
  return d;
}

/**
 * Resolve a vote to ONE corpus bill id, or null. Candidates are tried in the
 * order given (the caller puts the record's structured fields first and its
 * question text last); the first candidate that names a tracked bill type
 * decides, and it counts only if that bill is in the corpus. A simple
 * resolution (H.Res./S.Res.) — which is what a House rule vote is on — is not
 * a tracked type, so a rule vote never attaches to the bill it schedules: the
 * rule is its own measure, and lib/docket.mjs already refuses to read a rule
 * passing as the bill passing.
 *
 * @param {Array<string|null|undefined>} candidates
 * @param {Set<string>} corpus  bill ids like `hr-3633-119`
 * @param {number} congress
 */
export function resolveBillId(candidates, corpus, congress) {
  for (const text of candidates) {
    const hits = findCitations(text ?? '');
    if (hits.length === 0) continue;
    // findCitations builds its slug for the 119th; rebuild it for the vote's
    // own Congress so a future bump cannot silently cross-wire Congresses.
    const id = `${hits[0].type}-${hits[0].number}-${congress}`;
    return corpus.has(id) ? id : null;
  }
  return null;
}

/** "HR" + "5334" → "H.R. 5334"-ish text findCitations reads. */
export const legislationText = (type, number) =>
  type && number ? `${String(type).toUpperCase()} ${number}` : null;

// ---- House: Congress.gov API ------------------------------------------------

/**
 * One House roll call from the Congress.gov API's detail + members replies.
 * Totals come from the DETAIL reply's party tallies — an independent count
 * from the per-member listing, which is what lets the gate check one against
 * the other.
 *
 * @returns {ParsedRollCall}
 */
export function parseHouseApi(detail, members, { corpus, sourceUrl } = {}) {
  const d = detail?.houseRollCallVote;
  const m = members?.houseRollCallVoteMemberVotes;
  if (!d || !m) throw new VoteParseError('house API reply is missing houseRollCallVote / houseRollCallVoteMemberVotes');
  if (d.rollCallNumber !== m.rollCallNumber) throw new VoteParseError('house detail and members replies are for different roll calls');
  const totals = zeroCounts();
  const byParty = {};
  for (const p of d.votePartyTotal ?? []) {
    // `voteParty` is the letter ("R"); `party.type` carries the same letter.
    const letter = p.voteParty ?? p.party?.type;
    // No letter: a Congress.gov reply shape we can't check party by. That is
    // a disagreement, not an unreadable roll call: sync-votes falls back to
    // the Clerk's XML, which carries its own party table (a VoteParseError
    // would drop the roll call and fail the night's vote step instead).
    if (!PARTY_RE.test(letter ?? '')) throw new VotePartyDisagreement(`house API party total without a party letter: ${JSON.stringify(p.party ?? p.voteParty ?? null)}`);
    const row = { yea: Number(p.yeaTotal ?? 0), nay: Number(p.nayTotal ?? 0), present: Number(p.presentTotal ?? 0), notVoting: Number(p.notVotingTotal ?? 0) };
    const c = (byParty[letter] ??= zeroCounts());
    for (const k of POSITIONS) {
      totals[k] += row[k];
      c[k] += row[k];
    }
  }
  const votes = { yea: [], nay: [], present: [], notVoting: [] };
  const roster = [];
  /** The members reply's own party letters, counted: the second reading the
   *  party table is checked against, as parseHouseClerkXml does. */
  const fromMembers = {};
  let unlettered = null;
  for (const r of m.results ?? []) {
    if (!r.bioguideID) throw new VoteParseError('house member row without a bioguideID');
    const position = positionOf(r.voteCast);
    votes[position].push(r.bioguideID);
    if (PARTY_RE.test(r.voteParty ?? '')) (fromMembers[r.voteParty] ??= zeroCounts())[position]++;
    else unlettered ??= r.bioguideID;
    roster.push({ id: r.bioguideID, name: `${r.firstName ?? ''} ${r.lastName ?? ''}`.trim(), state: r.voteState });
  }
  const totalsByParty = finishPartyTotals(byParty);
  if (unlettered) {
    throw new VotePartyDisagreement(`house API member row ${unlettered} has no party letter, so the party table cannot be checked`);
  }
  const memberReading = finishPartyTotals(fromMembers);
  if (JSON.stringify(totalsByParty) !== JSON.stringify(memberReading)) {
    throw new VotePartyDisagreement(
      `house API votePartyTotal ${JSON.stringify(totalsByParty)} disagrees with the member rows' voteParty ${JSON.stringify(memberReading)}`
    );
  }
  const bill = resolveBillId(
    [legislationText(d.legislationType, d.legislationNumber), d.voteQuestion],
    corpus ?? new Set(),
    d.congress
  );
  return {
    roll: finishRoll({
      chamber: 'house',
      congress: d.congress,
      session: d.sessionNumber,
      roll: d.rollCallNumber,
      date: String(d.startDate ?? '').slice(0, 10),
      question: d.voteQuestion,
      result: d.result,
      bill,
      totals,
      totalsByParty,
      votes,
      source: sourceUrl ?? d.sourceDataURL ?? null,
    }),
    members: roster,
  };
}

// ---- House: clerk.house.gov XML (fallback) ---------------------------------

const MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12, january: 1, february: 2, march: 3, april: 4, june: 6, july: 7, august: 8, september: 9, october: 10, november: 11, december: 12 };
const pad = (n) => String(n).padStart(2, '0');

const tag = (src, name) => {
  const m = new RegExp(`<${name}\\b[^>]*>([\\s\\S]*?)</${name}>`, 'i').exec(src);
  return m ? decodeXml(m[1]).replace(/\s+/g, ' ').trim() : null;
};
const attr = (src, name) => {
  const m = new RegExp(`\\b${name}="([^"]*)"`, 'i').exec(src);
  return m ? decodeXml(m[1]) : null;
};
function decodeXml(s) {
  return String(s ?? '')
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCharCode(parseInt(n, 16)))
    .replace(/&quot;/g, '"').replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
}
const intOr0 = (s) => (s == null || s === '' ? 0 : Number.parseInt(s, 10));

/** "15-Sep-2026" → "2026-09-15". */
export function houseClerkDate(s) {
  const m = /^(\d{1,2})-([A-Za-z]{3})-(\d{4})$/.exec(String(s ?? '').trim());
  if (!m || !MONTHS[m[2].toLowerCase()]) throw new VoteParseError(`unreadable House action-date ${JSON.stringify(s)}`);
  return `${m[3]}-${pad(MONTHS[m[2].toLowerCase()])}-${pad(m[1])}`;
}

/** The Clerk's XML for one House roll call: `evs/{year}/roll{NNN}.xml`, the
 *  number zero-padded to three digits (the same URL Congress.gov's list gives
 *  as `sourceDataURL`, e.g. https://clerk.house.gov/evs/2026/roll072.xml). */
export const clerkRollUrl = (year, roll) =>
  `https://clerk.house.gov/evs/${year}/roll${String(roll).padStart(3, '0')}.xml`;

/** The Clerk's per-year index page, which lists the newest roll calls first. */
export const clerkIndexUrl = (year) => `https://clerk.house.gov/evs/${year}/index.asp`;

/**
 * The highest roll number the Clerk's index page for `year` lists. The page
 * links every roll call as `vote.asp?year=YYYY&rollnumber=N`; a link for any
 * other year, or a page with none, is not an index we can read, and THROWS —
 * a guessed upper bound would silently cut the listing short.
 */
export function parseClerkIndexMax(html, year) {
  let max = 0;
  for (const m of String(html ?? '').matchAll(/year=(\d{4})&(?:amp;)?rollnumber=(\d+)/gi)) {
    if (Number(m[1]) !== Number(year)) throw new VoteParseError(`clerk index for ${year} links a ${m[1]} roll call`);
    max = Math.max(max, Number(m[2]));
  }
  if (!max) throw new VoteParseError(`clerk index for ${year} lists no roll call`);
  return max;
}

/**
 * A House roll call's identity, date and bill from the Clerk XML's
 * <vote-metadata> ALONE — no member row is read. The keyless back-fill lists
 * the House this way: a roll call whose casts are not Yea/Nay (a Speaker
 * election's names, a quorum call's "Present") is identified and skipped here
 * without parseHouseClerkXml's position check throwing on it. The bill is
 * resolved exactly as parseHouseClerkXml resolves it (that function calls
 * this one), so the listing and the parse can never disagree about it.
 */
export function houseClerkMeta(xml, { corpus } = {}) {
  const src = String(xml ?? '');
  const meta = tag(src, 'vote-metadata');
  if (!meta) throw new VoteParseError('clerk XML has no <vote-metadata>');
  const congress = intOr0(tag(meta, 'congress'));
  const session = intOr0(tag(meta, 'session')); // "2nd" → 2
  const question = tag(meta, 'vote-question');
  return {
    congress,
    session,
    roll: intOr0(tag(meta, 'rollcall-num')),
    date: houseClerkDate(tag(meta, 'action-date')),
    question,
    result: tag(meta, 'vote-result'),
    bill: resolveBillId([tag(meta, 'legis-num'), question], corpus ?? new Set(), congress),
    /** The House amendment number when this is a vote on an amendment
     *  (<amendment-num>), else null. See lib/votes-backfill.mjs for why the
     *  back-fill skips these. */
    amendment: tag(meta, 'amendment-num') || null,
  };
}

/** One House roll call from the Clerk's XML. Same output as parseHouseApi.
 *  @returns {ParsedRollCall} */
export function parseHouseClerkXml(xml, { corpus, sourceUrl } = {}) {
  const src = String(xml ?? '');
  const { congress, session, roll, date, question, result, bill } = houseClerkMeta(src, { corpus });
  const byVote = /<totals-by-vote>([\s\S]*?)<\/totals-by-vote>/i.exec(src)?.[1] ?? '';
  const totals = {
    yea: intOr0(tag(byVote, 'yea-total')),
    nay: intOr0(tag(byVote, 'nay-total')),
    present: intOr0(tag(byVote, 'present-total')),
    notVoting: intOr0(tag(byVote, 'not-voting-total')),
  };
  const votes = { yea: [], nay: [], present: [], notVoting: [] };
  const roster = [];
  /** The count by party read off the member rows' own party letters — the
   *  second, independent reading the party table is checked against. */
  const fromMembers = {};
  for (const rv of src.matchAll(/<recorded-vote>([\s\S]*?)<\/recorded-vote>/gi)) {
    const leg = /<legislator\b([^>]*)>([\s\S]*?)<\/legislator>/i.exec(rv[1]);
    const id = leg ? attr(leg[1], 'name-id') : null;
    if (!id) throw new VoteParseError('clerk <recorded-vote> without a name-id');
    const position = positionOf(tag(rv[1], 'vote'));
    const party = attr(leg[1], 'party');
    if (!PARTY_RE.test(party ?? '')) throw new VoteParseError(`clerk <legislator name-id="${id}"> without a party letter`);
    votes[position].push(id);
    (fromMembers[party] ??= zeroCounts())[position]++;
    roster.push({ id, name: attr(leg[1], 'unaccented-name') ?? decodeXml(leg[2]).trim(), state: attr(leg[1], 'state') });
  }
  // The record's own party table. Its letters are the member rows' letters,
  // and the two readings must agree count for count, or the roll call is not
  // stored: a record that disagrees with itself is not one we can state.
  const byParty = {};
  for (const row of src.matchAll(/<totals-by-party>([\s\S]*?)<\/totals-by-party>/gi)) {
    const name = tag(row[1], 'party');
    const letter = CLERK_PARTY_LETTER[String(name ?? '').trim().toLowerCase()];
    if (!letter) throw new VoteParseError(`clerk <totals-by-party> names a party this parser cannot place: ${JSON.stringify(name)}`);
    const c = (byParty[letter] ??= zeroCounts());
    c.yea += intOr0(tag(row[1], 'yea-total'));
    c.nay += intOr0(tag(row[1], 'nay-total'));
    c.present += intOr0(tag(row[1], 'present-total'));
    c.notVoting += intOr0(tag(row[1], 'not-voting-total'));
  }
  if (Object.keys(byParty).length === 0) throw new VoteParseError('clerk XML has no <totals-by-party>');
  const totalsByParty = finishPartyTotals(byParty);
  const memberReading = finishPartyTotals(fromMembers);
  if (JSON.stringify(totalsByParty) !== JSON.stringify(memberReading)) {
    throw new VoteParseError(
      `clerk <totals-by-party> ${JSON.stringify(totalsByParty)} disagrees with the member rows' party letters ${JSON.stringify(memberReading)}`
    );
  }
  return {
    roll: finishRoll({
      chamber: 'house',
      congress,
      session,
      roll,
      date,
      question,
      result,
      bill,
      totals,
      totalsByParty,
      votes,
      source: sourceUrl ?? null,
    }),
    members: roster,
  };
}

// ---- Senate: senate.gov XML -------------------------------------------------

/** "September 15, 2026,  02:19 PM" → "2026-09-15". */
export function senateDate(s) {
  const m = /^([A-Za-z]+)\s+(\d{1,2}),\s*(\d{4})/.exec(String(s ?? '').trim());
  const mon = m ? MONTHS[m[1].toLowerCase()] : null;
  if (!m || !mon) throw new VoteParseError(`unreadable Senate vote_date ${JSON.stringify(s)}`);
  return `${m[3]}-${pad(mon)}-${pad(m[2])}`;
}

/**
 * The per-session vote menu → [{roll, date, issue, question}]. `date` is
 * built from the menu's "15-Sep" plus its <congress_year>.
 */
export function parseSenateMenu(xml) {
  const src = String(xml ?? '');
  const year = intOr0(tag(src, 'congress_year'));
  if (!year) throw new VoteParseError('senate vote menu has no <congress_year>');
  const out = [];
  for (const v of src.matchAll(/<vote>([\s\S]*?)<\/vote>/gi)) {
    const d = /^(\d{1,2})-([A-Za-z]{3})$/.exec(tag(v[1], 'vote_date') ?? '');
    out.push({
      roll: intOr0(tag(v[1], 'vote_number')),
      date: d && MONTHS[d[2].toLowerCase()] ? `${year}-${pad(MONTHS[d[2].toLowerCase()])}-${pad(d[1])}` : null,
      issue: tag(v[1], 'issue'),
      question: tag(v[1], 'question'),
    });
  }
  return out;
}

/**
 * One Senate roll call. `lisToBioguide(lis)` maps a senator's LIS id to a
 * bioguide id or returns null; an unmapped senator THROWS, because a position
 * we cannot attach to a person is a position we must not store.
 * @returns {ParsedRollCall}
 */
export function parseSenateXml(xml, { corpus, sourceUrl, lisToBioguide } = {}) {
  const src = String(xml ?? '');
  if (!/<roll_call_vote>/i.test(src)) throw new VoteParseError('senate XML has no <roll_call_vote>');
  const congress = intOr0(tag(src, 'congress'));
  const count = tag(src, 'count') ?? '';
  const totals = {
    yea: intOr0(tag(count, 'yeas')),
    nay: intOr0(tag(count, 'nays')),
    present: intOr0(tag(count, 'present')),
    notVoting: intOr0(tag(count, 'absent')),
  };
  const votes = { yea: [], nay: [], present: [], notVoting: [] };
  const roster = [];
  // The Senate's XML has no party table: the count by party is each member's
  // own <party> letter, counted by position.
  const byParty = {};
  for (const mm of src.matchAll(/<member>([\s\S]*?)<\/member>/gi)) {
    const lis = tag(mm[1], 'lis_member_id');
    const id = lis && lisToBioguide ? lisToBioguide(lis) : null;
    if (!id) throw new VoteParseError(`senator ${lis ?? '(no lis_member_id)'} does not resolve to a bioguide id`);
    const position = positionOf(tag(mm[1], 'vote_cast'));
    const party = tag(mm[1], 'party');
    if (!PARTY_RE.test(party ?? '')) throw new VoteParseError(`senator ${lis} has no party letter in the record`);
    votes[position].push(id);
    (byParty[party] ??= zeroCounts())[position]++;
    roster.push({ id, name: `${tag(mm[1], 'first_name') ?? ''} ${tag(mm[1], 'last_name') ?? ''}`.trim(), state: tag(mm[1], 'state') });
  }
  const doc = tag(src, 'document') ?? '';
  const docCongress = intOr0(tag(doc, 'document_congress')) || congress;
  const amendment = tag(src, 'amendment') ?? '';
  const questionText = tag(src, 'vote_question_text');
  const bill =
    docCongress === congress
      ? resolveBillId(
          [
            legislationText(tag(doc, 'document_type'), tag(doc, 'document_number')),
            tag(amendment, 'amendment_to_document_number'),
            questionText,
          ],
          corpus ?? new Set(),
          congress
        )
      : null;
  const tieVote = tag(tag(src, 'tie_breaker') ?? '', 'tie_breaker_vote');
  const roll = finishRoll({
    chamber: 'senate',
    congress,
    session: intOr0(tag(src, 'session')),
    roll: intOr0(tag(src, 'vote_number')),
    date: senateDate(tag(src, 'vote_date')),
    question: questionText,
    result: tag(src, 'vote_result'),
    bill,
    totals,
    totalsByParty: finishPartyTotals(byParty),
    votes,
    source: sourceUrl ?? null,
  });
  // The Vice President is not a member and is never in <members>; the record
  // carries a tie-breaking vote separately, and so do we.
  if (tieVote) roll.tieBreaker = { by: tag(tag(src, 'tie_breaker') ?? '', 'by_whom'), position: positionOf(tieVote) };
  return { roll, members: roster };
}

function finishRoll(r) {
  if (!r.congress || !r.session || !r.roll) throw new VoteParseError('roll call without congress/session/number');
  for (const k of POSITIONS) r.votes[k].sort();
  return {
    id: rollCallId(r.chamber, r.congress, r.session, r.roll),
    chamber: r.chamber,
    congress: r.congress,
    session: r.session,
    roll: r.roll,
    date: r.date,
    question: r.question ?? null,
    result: r.result ?? null,
    bill: r.bill,
    totals: r.totals,
    totalsByParty: r.totalsByParty,
    source: r.source,
    votes: r.votes,
  };
}

/** Stable order for the file: chamber, then congress/session/roll. */
export const compareRollCalls = (a, b) =>
  a.chamber.localeCompare(b.chamber) || a.congress - b.congress || a.session - b.session || a.roll - b.roll;

/**
 * The chamber fields of one roster entry after a roll call in `chamber` names
 * the member. A member who has voted in BOTH chambers inside the file's window
 * (a representative appointed or elected to the Senate mid-Congress — Kevin
 * Hern, H001082, first voted as a senator on 2026-12-02) keeps every vote on
 * file: the entry records `chambers: ['house', 'senate']`, and `chamber` is the
 * seat data/legislators.json holds for them now, else the one already on file.
 * A member seen in one chamber only keeps the plain `{ chamber }` shape, so the
 * file does not change for anyone else.
 *
 * @param {{ chamber?: string, chambers?: string[] } | undefined} prev
 * @param {'house'|'senate'} chamber
 * @param {{ type?: string } | undefined} current  data/legislators.json entry
 */
export function rosterChambers(prev, chamber, current) {
  const served = new Set(prev ? (prev.chambers ?? [prev.chamber]) : []);
  served.add(chamber);
  if (served.size < 2) return { chamber };
  const now = current?.type === 'sen' ? 'senate' : current?.type === 'rep' ? 'house' : prev?.chamber ?? chamber;
  return { chamber: now, chambers: ['house', 'senate'] };
}

// ---- the gate ---------------------------------------------------------------

/**
 * Judge a votes document. Pure; returns failures (block the commit),
 * warnings, and notes. Callers: scripts/check-votes.mjs (CI and the nightly,
 * pre-commit) and scripts/sync-votes.mjs (refuses to WRITE a failing file).
 *
 * @param {{ data: any, fileBytes?: number, corpus: Set<string>,
 *           legislators: Array<{bioguide:string,type:string,state:string}>,
 *           vacancies: Array<{state:string,district:number}>, now?: number }} input
 */
export function verifyVotes({ data, fileBytes = 0, corpus, legislators, vacancies, now = Date.now() }) {
  const failures = [];
  const warnings = [];
  const notes = [];
  const fail = (m) => failures.push(m);
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return { failures: ['votes file is not a JSON object'], warnings, notes, resolution: { current: 0, vacancy: 0, departed: 0 } };
  }
  const meta = data._meta ?? {};
  if (meta.schema !== VOTES_SCHEMA) fail(`_meta.schema is ${JSON.stringify(meta.schema)}, this build reads ${VOTES_SCHEMA}`);
  if (fileBytes > VOTES_MAX_BYTES) fail(`file is ${fileBytes} bytes, over the ${VOTES_MAX_BYTES}-byte ceiling`);
  if (!DATE_RE.test(meta.floor ?? '')) fail(`_meta.floor ${JSON.stringify(meta.floor)} is not a YYYY-MM-DD date`);
  if (!ISO_SECONDS_RE.test(meta.updatedAt ?? '') || Number.isNaN(Date.parse(meta.updatedAt))) {
    fail(`_meta.updatedAt ${JSON.stringify(meta.updatedAt)} is not a seconds-precision ISO-8601 datetime`);
  } else if (Date.parse(meta.updatedAt) > now + 5 * 60_000) {
    fail(`_meta.updatedAt ${meta.updatedAt} is in the future`);
  }
  for (const chamber of ['house', 'senate']) {
    const c = meta.cursor?.[chamber];
    if (typeof c !== 'string' || !CURSOR_RE.test(c)) {
      fail(`_meta.cursor.${chamber} ${JSON.stringify(c)} is not CONGRESS-SESSION-ROLL (e.g. "119-2-309") — a date is not a roll-call cursor`);
    }
  }

  const roster = new Map();
  if (!Array.isArray(data.members)) fail('members is not an array');
  for (const m of data.members ?? []) {
    if (!m || typeof m.id !== 'string' || !/^[A-Z]\d{6}$/.test(m.id)) { fail(`roster entry with a malformed bioguide id: ${JSON.stringify(m)}`); continue; }
    if (roster.has(m.id)) fail(`roster lists ${m.id} twice`);
    if (!m.name || typeof m.name !== 'string') fail(`roster entry ${m.id} has no name`);
    if (!/^[A-Z]{2}$/.test(m.state ?? '')) fail(`roster entry ${m.id} has no two-letter state`);
    if (m.chamber !== 'house' && m.chamber !== 'senate') fail(`roster entry ${m.id} has chamber ${JSON.stringify(m.chamber)}`);
    if (m.chambers !== undefined && JSON.stringify(m.chambers) !== '["house","senate"]') {
      fail(`roster entry ${m.id}: chambers ${JSON.stringify(m.chambers)} — only ["house","senate"], for a member who voted in both`);
    }
    roster.set(m.id, m);
  }

  const current = new Map((legislators ?? []).map((l) => [l.bioguide, l]));
  const statesByChamber = { house: new Set(), senate: new Set() };
  for (const l of legislators ?? []) statesByChamber[l.type === 'sen' ? 'senate' : 'house'].add(l.state);
  const houseVacantStates = new Set((vacancies ?? []).map((v) => v.state));
  for (const s of houseVacantStates) statesByChamber.house.add(s);

  const referenced = new Set();
  const resolution = { current: 0, vacancy: 0, departed: 0 };
  const seenIds = new Set();
  if (!Array.isArray(data.rollCalls)) fail('rollCalls is not an array');
  for (const r of data.rollCalls ?? []) {
    const where = r?.id ?? '(no id)';
    if (!r || typeof r !== 'object') { fail('a roll call is not an object'); continue; }
    if (r.chamber !== 'house' && r.chamber !== 'senate') { fail(`${where}: chamber ${JSON.stringify(r.chamber)}`); continue; }
    if (r.id !== rollCallId(r.chamber, r.congress, r.session, r.roll)) fail(`${where}: id does not match chamber/congress/session/roll`);
    if (seenIds.has(r.id)) fail(`${where}: listed twice`);
    seenIds.add(r.id);
    if (!DATE_RE.test(r.date ?? '')) fail(`${where}: date ${JSON.stringify(r.date)} is not YYYY-MM-DD`);
    else {
      if (DATE_RE.test(meta.floor ?? '') && r.date < meta.floor) fail(`${where}: dated ${r.date}, before the file's floor ${meta.floor}`);
      if (Date.parse(`${r.date}T00:00:00Z`) > now + 86_400_000) fail(`${where}: dated in the future (${r.date})`);
    }
    if (!r.question) fail(`${where}: no question text`);
    if (!r.result) fail(`${where}: no result`);
    if (!corpus.has(r.bill)) fail(`${where}: bill ${JSON.stringify(r.bill)} is not in data/bills.json`);
    if (!/^https:\/\/(clerk\.house\.gov|www\.senate\.gov)\//.test(r.source ?? '')) fail(`${where}: source ${JSON.stringify(r.source)} is not the official record URL`);
    const seatCap = r.chamber === 'house' ? 441 : 100;
    let members = 0;
    const inThisRoll = new Set();
    for (const k of POSITIONS) {
      const ids = r.votes?.[k];
      if (!Array.isArray(ids)) { fail(`${where}: votes.${k} is not an array`); continue; }
      const t = r.totals?.[k];
      if (!Number.isInteger(t)) fail(`${where}: totals.${k} is not an integer`);
      else if (t !== ids.length) fail(`${where}: totals.${k} is ${t} but ${ids.length} member(s) are recorded ${k}`);
      members += ids.length;
      for (const id of ids) {
        if (inThisRoll.has(id)) fail(`${where}: ${id} is recorded twice`);
        inThisRoll.add(id);
        referenced.add(id);
        const m = roster.get(id);
        if (!m) { fail(`${where}: ${id} is not in the members roster`); continue; }
        if (!(m.chambers ?? [m.chamber]).includes(r.chamber)) fail(`${where}: ${id} is a ${m.chamber} roster entry voting in the ${r.chamber}`);
      }
    }
    if (members === 0) fail(`${where}: no member positions`);
    if (members > seatCap) fail(`${where}: ${members} positions, more than the ${r.chamber}'s ${seatCap} seats`);
    // The count by party (2026-09-29): present on every roll call, keyed by
    // the record's party letters, each party counting at least one member,
    // and adding up to the tally position by position — the tally the
    // positions above are already pinned to.
    if (!hasPartyTotals(r)) {
      fail(`${where}: no totalsByParty — every roll call carries the record's own count by party`);
    } else {
      const sums = zeroCounts();
      for (const [party, c] of Object.entries(r.totalsByParty)) {
        if (!PARTY_RE.test(party)) fail(`${where}: totalsByParty key ${JSON.stringify(party)} is not a party letter as the record writes it`);
        if (!c || typeof c !== 'object' || Array.isArray(c)) { fail(`${where}: totalsByParty.${party} is not an object`); continue; }
        for (const k of Object.keys(c)) if (!POSITIONS.includes(k)) fail(`${where}: totalsByParty.${party}.${k} is not a position`);
        let counted = 0;
        for (const k of POSITIONS) {
          const n = c[k];
          if (!Number.isInteger(n) || n < 0) { fail(`${where}: totalsByParty.${party}.${k} is not a non-negative integer`); continue; }
          sums[k] += n;
          counted += n;
        }
        if (counted === 0) fail(`${where}: totalsByParty.${party} counts no member`);
      }
      for (const k of POSITIONS) {
        if (Number.isInteger(r.totals?.[k]) && sums[k] !== r.totals[k]) {
          fail(`${where}: totalsByParty adds up to ${sums[k]} ${k}, but totals.${k} is ${r.totals[k]}`);
        }
      }
    }
    if (r.tieBreaker && !POSITIONS.includes(r.tieBreaker.position)) fail(`${where}: tieBreaker.position ${JSON.stringify(r.tieBreaker.position)}`);
  }

  // Every member id resolves: to a current legislator; else (departed,
  // replaced, or sworn in after the last weekly legislators refresh) to its
  // own roster record, whose seat must be one the chamber actually has — a
  // House state with a recorded vacancy counts as `vacancy`.
  for (const id of referenced) {
    const m = roster.get(id);
    if (!m) continue; // already failed above
    if (current.has(id)) { resolution.current++; continue; }
    if (!statesByChamber[m.chamber]?.has(m.state)) {
      fail(`${id} (${m.name}) resolves to no legislator and to no ${m.chamber} seat in ${m.state}`);
      continue;
    }
    if (m.chamber === 'house' && houseVacantStates.has(m.state)) resolution.vacancy++;
    else resolution.departed++;
  }
  for (const id of roster.keys()) if (!referenced.has(id)) warnings.push(`roster entry ${id} is referenced by no roll call`);
  notes.push(
    `${(data.rollCalls ?? []).length} roll call(s) (${(data.rollCalls ?? []).filter((r) => r?.chamber === 'house').length} House, ${(data.rollCalls ?? []).filter((r) => r?.chamber === 'senate').length} Senate) across ${new Set((data.rollCalls ?? []).map((r) => r?.bill)).size} bill(s); members resolve: ${resolution.current} current, ${resolution.vacancy} in a vacant-seat state, ${resolution.departed} departed/replaced`
  );
  return { failures, warnings, notes, resolution };
}
