import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { ArrowLeft, ExternalLink } from 'lucide-react';
import { setRequestLocale, getTranslations, getFormatter } from 'next-intl/server';
import { routing } from '@/i18n/routing';
import { getPathname, Link } from '@/i18n/navigation';
import { ActionPanel } from '@/components/ActionPanel';
import { BillJourney } from '@/components/BillJourney';
import { CoverageSection } from '@/components/CoverageSection';
import { FloatingCallButton } from '@/components/FloatingCallButton';
import { DecodedSections } from '@/components/DecodedSections';
import { JsonLd } from '@/components/JsonLd';
import { ReadReceipt } from '@/components/ReadReceipt';
import { SharePanel } from '@/components/SharePanel';
import { TldrStrip } from '@/components/TldrStrip';
import { VoteRecord } from '@/components/VoteRecord';
import { WalkthroughDisclosure } from '@/components/call-walkthrough/WalkthroughDisclosure';
import { FloorEvidence } from '@/components/FloorEvidence';
import { FloorRecessNote } from '@/components/FloorRecessNote';
import { SettledPanel } from '@/components/SettledPanel';
import { EndedPanel } from '@/components/EndedPanel';
import { ConcurrentExplainer } from '@/components/ConcurrentExplainer';
import { GlossaryTerm } from '@/components/GlossaryTerm';
import { Chip, FloorVotePanel, Stamp } from '@/components/system';
import { coverageCheckedAtWithTwins, coverageShownOnBillPage, coverageTier, getCoverageWithTwins } from '@/lib/coverage';
import { COVERAGE_BOX_ON } from '@/lib/coverage-switch';
import { StalenessNote } from '@/components/StalenessNote';
import { repRoleKey } from '@/components/RepCard';
import {
  amendedInCommitteeSince,
  amendedSince,
  billSponsor,
  changedSince,
  decodeSource,
} from '@/lib/bill-provenance';
import { billSlug, getAllBills, getBill, getLegislator, hasMemberPage, localizeBill } from '@/lib/core';
import { formatCitation } from '@/lib/format';
import { dataAsOfString, getFreshness } from '@/lib/freshness';
import { hreflangAlternates } from '@/lib/hreflang';
import {
  billFloorBand,
  deriveJourney,
  endedAdoption,
  lastFailedVote,
  liveCallTarget,
  statusKeyFor,
  type SettledDecision,
} from '@/lib/journey';
import { buildBillJsonLd } from '@/lib/jsonld';
import { billRail } from '@/lib/bill-rail';
import { getMomentsForBill } from '@/lib/moments';
import { chamberSession, floorSignalsCheckedAt, rungFor } from '@/lib/docket';
import { journeySessionFrom } from '@/lib/floor-session';
import { SITE_ORIGIN } from '@/lib/site';
import { DESK_COLS } from '@/lib/layout';
import { shareAddress, shareTablesFor } from '@/lib/share-address';
import { settledDecisionDate, settledVoteGroups } from '@/lib/settled-votes';
import { adoptedConcurrentReading, isConcurrentResolution } from '@/lib/concurrent-explainer';
import { votesCoverage, votesForBill, votingMember } from '@/lib/votes';

/*
 * THE BILL PAGE — a desk, not a scroll.
 *
 * Two columns, always: a reading column and a "Make your call" rail that
 * sticks across every row of the grid, so the call is on screen at every
 * scroll depth. A single-column bill page got a previous build rejected;
 * this constraint is written down in DESIGN.md and is not a preference.
 *
 * The grid opens IMMEDIATELY under the h1. Everything that describes the
 * bill rather than doing the job — the status tracker, the sync stamp, the
 * official legal title — sits below the reading column or inside a
 * disclosure, so the reading column and the rail both break the first
 * screen instead of starting a thousand pixels down.
 *
 * DATA-GATED LOUDNESS: at most one full-bleed floor panel (stone since the
 * owner's look of 2026-11-13; the green enamel before), and only
 * when one of the three dated floor facts amber is allowed to carry is true of
 * this bill — the chamber's OWN published schedule names it (`announced`, the
 * ladder's T0 rung, quoted with its attribution), or the record says it stands
 * on a floor calendar (`floorCalendarChamber`), or the record says a floor vote
 * on it is still ahead (`floorPendingChamber`) — with the date of that fact,
 * and inside the signal window that fact's own clock runs on. One gate,
 * `billFloorBand` in lib/journey.ts; the two record halves are stricter than
 * `status === "floor_vote"` on purpose and the announced half is deliberately
 * exempt from it (a measure that has reached the floor derives `committee`).
 * The amber-gate rationale lives with the functions, the record half's
 * freshness with `isSignalFresh`, and the schedule's with `signalIsLive`.
 */

/*
 * TRUE 404s INSIDE THE LOCALE BOUNDARY (Phase-1 P1 pair, 2026-08-04).
 * `dynamicParams = false` rejected unknown slugs at the ROUTING layer —
 * above the locale boundary — so a Spanish visitor following a dropped bill
 * link got the bare English root not-found (no chrome, lang="en"): the
 * bilingual-parity hard rule broken exactly where a re-synced corpus
 * produces dead links. `true` + the getBill()/getMoments() notFound() guard
 * below keeps the SAME anti-soft-404 posture (notFound() sends a real 404
 * status, never a cached 200 with the site's own title — the original
 * comment's fear) while rendering app/[locale]/not-found.tsx with header,
 * footer, and the right lang.
 */
export const dynamicParams = true;

export function generateStaticParams() {
  return routing.locales.flatMap((locale) =>
    getAllBills().map((b) => ({ locale, id: billSlug(b) }))
  );
}

export async function generateMetadata({
  params,
}: {
  params: Promise<{ locale: string; id: string }>;
}): Promise<Metadata> {
  const { locale, id } = await params;
  const raw = getBill(id);
  if (!raw) notFound();
  const bill = localizeBill(raw, locale);
  const title = `${formatCitation(bill.bill_type, bill.bill_number)} — ${bill.ai_headline ?? bill.short_title ?? bill.title}`;
  const description = bill.ai_summary?.slice(0, 160);
  // Canonical, slug-only URLs (no query params, no stance — same rule as
  // SharePanel): the absolute origin lives in lib/site.ts, nowhere else.
  const urlFor = (l: string) => `${SITE_ORIGIN}${getPathname({ locale: l, href: `/bills/${id}` })}`;
  return {
    title,
    description,
    // hreflangAlternates (lib/hreflang.ts) is the same canonical/language-map
    // shape this page originated in PR #30, generalized site-wide and with
    // an x-default entry added (S22 hreflang correctness pass).
    alternates: hreflangAlternates(locale, `/bills/${id}`),
    openGraph: {
      title,
      description,
      url: urlFor(locale),
      siteName: 'Oravan',
      type: 'website',
      locale: locale === 'es' ? 'es_ES' : 'en_US',
      alternateLocale: locale === 'es' ? 'en_US' : 'es_ES',
      // og:image comes from the file convention (./opengraph-image.tsx),
      // which overrides anything set here — don't duplicate it.
    },
    twitter: { card: 'summary_large_image' },
  };
}

/** The page's one wrapper: the site shell, 1216 of content on the desk. */
// Was max-w-[70rem] with a clamped gutter, which put this page's content on a
// DIFFERENT left edge from the header and footer at every width — and the
// disagreement flipped sign across the breakpoints (+16px at 1024, −32px at
// 1440). max-w-page px-4 is the site rail every other route already sits on.
// Since the layout pass of 2026-11-28 the desk is DESK_COLS (lib/layout.ts):
// 1216 = 608 of reading + 64 + a 544 rail, and the header uses the same two
// tracks (headline left, record facts right).
const WRAP = 'mx-auto w-full max-w-page px-4';

/** The desk's explicit row template, one auto row per block in the reading
 *  column (see the desk below for why). Written out in full so Tailwind sees
 *  every class: the read, the tracker and the share row always, plus the
 *  vote record and the call demo when they render. */
const DESK_ROWS: Record<number, string> = {
  3: 'min-[62rem]:grid-rows-[repeat(3,auto)]',
  4: 'min-[62rem]:grid-rows-[repeat(4,auto)]',
  5: 'min-[62rem]:grid-rows-[repeat(5,auto)]',
};

/*
 * WHICH of the three dated floor facts the band is standing on is decided by
 * `billFloorBand` (lib/journey.ts) and named by `FloorBandKind` — the same
 * three kinds, in the same rung order, that the homepage crown carries
 * (`FloorFeatureKind` in components/system/FloorVotePanel.tsx). `announced` is
 * the chamber's own published schedule; `calendar` is a placement the record
 * printed; `pending` is a floor vote still ahead of the bill.
 */

/*
 * The band's copy, one key per (fact × chamber) — a table rather than nested
 * ternaries, because there are four sentences now and every one of them is a
 * claim about the record. The gate above decides both coordinates from the
 * record's own sentence; nothing here decides anything, it only looks up copy.
 *
 * The chip keys are EXACTLY the ones the homepage crown looks up (see
 * FLOOR_LABEL_KEYS in app/[locale]/page.tsx), so a bill crowned "Floor vote
 * pending in the Senate" reads the identical sentence one click later. Every
 * key in this table exists in EN and ES.
 */
const FLOOR_COPY = {
  /*
   * THE ANNOUNCED ROW (2026-08-12). Its chip strings are the crown's own
   * (`bill.floor.announced*`), so a bill announced on the homepage reads the
   * identical sentence one click later — that identity is the seam this row
   * closed. The other three strings are page-scoped and new, because this
   * page's band speaks a full sentence where the crown prints a chip, and the
   * existing sentences claim something else: "queued for a vote of the full
   * Senate" is the CALENDAR claim, and the announcement is both stronger (the
   * chamber itself named it) and narrower (it names no vote date, ever). The
   * status label is chamber-neutral on purpose — the chamber is already in the
   * chip directly above it.
   *
   * THE FOOTNOTE (owner decision D13, 2026-09-18) is the announced row's alone,
   * and it is the sentence this band owes a reader now that it comes down on
   * its own: the announcement is a live fact only until the chamber's record
   * answers it, and until 2026-09-18 nothing said so. On 2026-09-03 seventeen
   * of the eighteen bills the site called "Deciding now" carried a floor
   * outcome in their own record while this panel was still saying offices tally
   * calls until it happens — so the rule is now enforced (lib/docket.mjs's
   * `announcementAnswered`) AND stated. The other two rows keep null: a
   * placement and a pending motion are the bill's OWN record, and they already
   * fall out of the band the moment that record moves.
   */
  announced: {
    house: {
      chip: 'bill.floor.announcedHouse',
      headline: 'bill.floor.headlineAnnouncedHouse',
      status: 'bill.floor.statusAnnounced',
      meta: 'bill.floor.metaAnnounced',
      footnote: 'bill.floor.metaAnnouncedFootnote',
    },
    senate: {
      chip: 'bill.floor.announcedSenate',
      headline: 'bill.floor.headlineAnnouncedSenate',
      status: 'bill.floor.statusAnnounced',
      meta: 'bill.floor.metaAnnounced',
      footnote: 'bill.floor.metaAnnouncedFootnote',
    },
  },
  calendar: {
    house: {
      chip: 'bill.floor.calendarHouse',
      headline: 'bill.floor.headlineHouse',
      status: 'bills.status.floor_vote',
      meta: 'bill.floor.meta',
      footnote: null,
    },
    senate: {
      chip: 'bill.floor.calendarSenate',
      headline: 'bill.floor.headlineSenate',
      status: 'bills.status.floor_vote',
      meta: 'bill.floor.meta',
      footnote: null,
    },
  },
  pending: {
    house: {
      chip: 'bill.floor.pendingHouse',
      headline: 'bill.floor.headlinePendingHouse',
      status: 'bill.floor.statusPending',
      meta: 'bill.floor.metaPending',
      footnote: null,
    },
    senate: {
      chip: 'bill.floor.pendingSenate',
      headline: 'bill.floor.headlinePendingSenate',
      status: 'bill.floor.statusPending',
      meta: 'bill.floor.metaPending',
      footnote: null,
    },
  },
} as const;

export default async function BillPage({
  params,
}: {
  params: Promise<{ locale: string; id: string }>;
}) {
  const { locale, id } = await params;
  setRequestLocale(locale);
  const raw = getBill(id);
  if (!raw) notFound();
  const bill = localizeBill(raw, locale);
  // Coverage is the same articles regardless of locale (chrome is localized).
  // It includes, as they are, the articles stored under any bill the record
  // lists as identical to this one (owner, 2026-11-13: "Yes, show it under
  // the bill as it is."; lib/coverage.ts, getCoverageWithTwins).
  const { articles: coverage, twins: coverageTwins } = getCoverageWithTwins(id);

  const t = await getTranslations();
  const format = await getFormatter();
  /*
   * Bill dates arrive as bare `YYYY-MM-DD` — a calendar day, with no time and
   * no zone. `new Date("2026-05-07")` parses that as UTC midnight, so
   * formatting it in the server's local zone renders "May 6" west of
   * Greenwich. That was already wrong for the introduced/last-action lines;
   * it becomes unacceptable inside the amber chip, whose entire licence is
   * that the date beside the claim is correct. UTC in, UTC out.
   */
  const fmtDate = (d: string) =>
    format.dateTime(new Date(d), {
      year: 'numeric',
      month: 'long',
      day: 'numeric',
      timeZone: 'UTC',
    });
  const fmtShort = (d: string) =>
    format.dateTime(new Date(d), {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
      timeZone: 'UTC',
    });
  /* The stamp is the SYNC instant, not a calendar day, and it has to read
     identically to `dataAsOfString`'s sentence beside it — so it is formatted
     in the same zone that helper uses (the runtime's), never forced to UTC. */
  const fmtStamp = (iso: string) =>
    format.dateTime(new Date(iso), { year: 'numeric', month: 'short', day: 'numeric' });
  // KTD-1: the one accessor (and one phrasing helper) behind every "as of"
  // claim - no surface reads data/sync-state.json or assembles the stamp.
  const dataAsOf = await dataAsOfString(locale);
  const checkedAt = getFreshness().checkedAt;

  const citation = formatCitation(bill.bill_type, bill.bill_number);
  const displayTitle = bill.ai_headline ?? bill.short_title ?? bill.title;
  const hasDecode = Boolean(bill.ai_summary || bill.ai_sections);
  /* TWO RECORD FACTS THE PAGE NEVER PRINTED (audit 2026-09-27). /citations
     lists the sponsor among the copied official-record fields, and until now
     no bill page showed one (SY-33). And a decode never said which text it
     read, so a bill amended in committee or on the floor after that text
     still read as current (SY-25). Both come from lib/bill-provenance.ts, and
     both print nothing when the stored record does not hold the fact. */
  const sponsor = billSponsor(raw, { legislator: getLegislator, formerMember: votingMember, hasPage: hasMemberPage });
  const source = hasDecode ? decodeSource(bill) : null;
  const changedAfter = changedSince(amendedSince(source, votesForBill(id)), amendedInCommitteeSince(source, raw));
  // The provenance ritual's status fragment, through the label gate — which
  // reads the date as well as the sentence since N3 (see statusLabelKey below).
  const statusKey = statusKeyFor(bill);
  // Headlines often already name the bill; don't repeat the citation (same
  // rule the action panel uses for call-log labels).
  const norm = (x: string) => x.toLowerCase().replace(/[.\s]/g, '');
  const shareText = norm(displayTitle).includes(norm(citation))
    ? displayTitle
    : `${citation} — ${displayTitle}`;
  // The reading-history label, built by the SAME rule (and the same middot)
  // ActionPanel uses for call-log labels — the civic record prints read
  // rows directly above call rows, and two labelling idioms in one list
  // would read as two different products.
  //
  // BOTH locales' labels, at render time (2026-08-04 walkthrough P1:
  // /es/record printed stored English titles verbatim). The record lives
  // only in localStorage, so the locale it will one day be READ in is
  // unknowable at write time — capture both here, where the counterpart
  // corpus is already on disk, rather than ever resolving labels over the
  // network from a page whose contents are private to the device.
  const recordLabelFor = (l: string) => {
    const b = localizeBill(raw, l);
    const dt = b.ai_headline ?? b.short_title ?? b.title;
    return norm(dt).includes(norm(citation)) ? dt : `${citation} · ${dt}`;
  };
  const recordLabels = { en: recordLabelFor('en'), es: recordLabelFor('es') };
  const recordLabel = recordLabelFor(locale);
  // The link the share panel hands out (DRAFT, waits for the owner): the
  // bill's short address: a record short title's name when this bill alone
  // carries it, else a name it shares (it opens the page listing the bills;
  // the owner's share = b, Nov 15, 2026), else its number, else the full
  // address (lib/share-address.ts).
  // Built at build time; never a query, a stance or a locale-tracking param.
  // The origin lives in lib/site.ts.
  const shareUrl = shareAddress(raw, locale, shareTablesFor(getAllBills()));

  // Article (+ FAQPage when the decode structure supports it) — lib/jsonld.ts.
  const jsonLd = await buildBillJsonLd(bill, locale, id);

  /*
   * The one loud band, or nothing at all. THREE halves of the gate, and every
   * one of them is load-bearing: one of the record's own FLOOR facts earns the
   * claim, the date earns the amber, and `isSignalFresh` earns the present
   * tense.
   *
   * The freshness half was missing until 2026-08-09, and it was the whole of
   * that defect. The band asserts "This bill is queued for a vote of the full
   * Senate" — a claim about right now — over placements of literally unlimited
   * age: /en/bills/s-1776-118 rendered it, with an amber chip, off a
   * 118th-Congress placement dated 2024-09-24, for a Congress that has since
   * ended. 261 of the corpus's 313 dated calendar placements sit outside the
   * 14-day window, so the loudest surface on the page was mostly making a
   * claim its own date refuted. Same lib the homepage crown gates on
   * (lib/signal-window.ts → lib/urgency.mjs), so the two surfaces cannot
   * disagree about what "now" means; the window's rationale lives with
   * isSignalFresh itself.
   *
   * WHICH FACT — the second half of the 2026-08-09 owner ruling, which this
   * page had not yet been given (2026-08-11). Amber may carry either of two
   * dated floor facts: a calendar PLACEMENT, or a floor vote still PENDING
   * (cloture filed, motion to proceed made, proceedings postponed, a rule
   * reported — the fail-closed allow-list in lib/journey.ts). The homepage
   * crown reads both (`selectFloorVoteFeature`); this page read only the
   * first, so a bill the homepage crowned "Floor vote pending in the Senate"
   * lost the band, the amber and the claim one click later and printed the
   * weaker "Floor activity" over the identical record — the promise
   * evaporating between two surfaces reading the same row. H.R. 3633's Senate
   * cloture motion of 2026-08-08 is today's live example.
   *
   * The two facts are mutually exclusive by construction (FLOOR_SETTLED is
   * floorPendingChamber's rule 0, and a placement is checked first anyway), so
   * this is still ONE band carrying ONE dated fact — never two.
   *
   * THE THIRD FACT — `announced` (2026-08-12), and the seam it closes. Above
   * both record facts sits the chamber's OWN published schedule naming this
   * bill (the ladder's T0 rung, data/floor-signals.json, re-read hourly). It is
   * the one fact that may render over a bill whose derived status is not
   * `floor_vote`, and that exemption is the point of it: Congress overwrites
   * `last_action_text` the moment a measure reaches the floor, so the status
   * falls back to `committee` exactly when the bill matters most. Until this
   * change the homepage crowned such a bill and this page showed NO band one
   * click later — the same seam #207 closed for `pending`, one rung up.
   *
   * The gate is `billFloorBand` in lib/journey.ts, which the crown's own kinds
   * mirror; the announcement reaches it through `rungFor`, which is
   * terminal-first (a signed law is never announced) and drops a signal the
   * hour the chamber pulls the bill or the workflow goes dark. The band then
   * prints the ANNOUNCEMENT's own publication date and quotes the chamber's
   * sentence with its attribution — never a vote date, which no record here
   * carries.
   *
   * An aged or settled record falls to the page's ordinary paper state, which
   * is the honest result and needs no new copy.
   *
   * THE FOURTH CONDITION — THE CHAMBER HAS TO BE MEETING (owner rulings D1+D2,
   * 2026-08-15). Both record facts are present-tense claims that something can
   * happen next, and through a period when a chamber gavels in and straight
   * back out nothing can. The record does not move either, so a cloture motion
   * filed the day before the chambers went out keeps clearing the 14-day
   * window and keeps the band saying "a vote of the full Senate is still ahead
   * of this bill" — right now — for as long as the window lasts.
   *
   * WHAT DOES *NOT* CHANGE, and this is the load-bearing half: the gate still
   * returns the band, carrying `suspended`, rather than null. The status label
   * two blocks down is derived from the SAME result, so a null here would
   * quietly drop "Floor vote pending" back to the shared key's "Floor
   * activity" — the seam #207 closed. The record still says what it says; only
   * the loud present-tense band stands down, and `<FloorRecessNote>` takes its
   * slot in ruled paper. `announced` is exempt by construction (a chamber that
   * published a schedule naming this bill is meeting), enforced inside
   * `floorFactSuspended` rather than here.
   */
  const rung = rungFor(bill, id);
  const announcement = rung.tier === 't0' ? rung.announced : null;
  const floorBand = billFloorBand(
    bill,
    announcement ? { chamber: announcement.chamber, published: announcement.published } : null,
    // `now` keeps its default; the session resolver is the fourth argument.
    undefined,
    (c) => chamberSession(c)
  );
  const floorCopy = floorBand ? FLOOR_COPY[floorBand.kind][floorBand.chamber] : null;

  /*
   * THE RAIL ROUTES ON THE SAME DATED FACT THE BAND QUOTES (2026-09-27 audit,
   * SY-06). The band above has read the chamber's own schedule since
   * 2026-08-12; the call rail read only the bill's record, so on the one bill
   * the Senate's program named for its next meeting the header said "On the
   * floor schedule" while the panel listed the reader's House member first
   * with no line saying the senators were the live call.
   *
   * Same `announcement`, same gate (`rungFor`: terminal-first, `signalIsLive`,
   * retired once the announcing chamber votes). `liveCallTarget` adds two
   * stricter conditions of its own — the announcement must be dated, and the
   * announcing chamber must be `in_session` — so this can only ever ADD the
   * existing routing line and the reordering where the chamber is actually
   * meeting on the bill, never remove a dial. Without an announcement the
   * rail routes exactly as it did before.
   */
  const liveTarget = liveCallTarget(
    bill,
    announcement
      ? {
          chamber: announcement.chamber,
          published: announcement.published,
          session: chamberSession(announcement.chamber),
        }
      : null,
    // §5: while the chamber is out, the routing line is the aged path's.
    (c) => chamberSession(c)
  );

  /*
   * NO DECISION LEFT (owner, 2026-09-28, UX question Q9 answered "a"; which
   * records count, owner's pick (a), 2026-09-29: "Only a law or a failed final
   * vote counts as finished."): a law or a rejected vote to pass the measure
   * (and, since 2026-09-29, a concurrent resolution both chambers agreed to
   * in one form, which goes to no president: H.Con.Res. 86)
   * gets the record-only panel instead of the call panel — the record's
   * outcome and how the reader's members voted, with no stance, no script and
   * no number (page 1, rule 6: a settled decision shows no call apparatus).
   * The same reading drops the floating call button and the "see how a call
   * works" demo below, which only ever pointed at a call.
   *
   * EVERYTHING ELSE KEEPS THE CALL, including a veto (Congress can still vote
   * to override it) and a failed procedural vote. On the last, pick (a)'s
   * second half — "Procedural failures keep the call panel, with a line saying
   * the last attempt failed" — is `lastAttempt`: one sentence above the
   * stances with the chamber, the record's tally and the record's date for
   * that action, and nothing about what happens next.
   */
  /*
   * EVERY CALL-APPARATUS SWITCH ON THIS PAGE comes from `rail` (lib/bill-rail.ts):
   * which panel stands in the rail, and whether the floating call button, the
   * call demo and the Call-tab target render. tests/bill-rail.unit.spec.ts
   * runs it with an ended Congress in CI and pins that nothing below renders
   * call apparatus any other way.
   *
   * `settled` is lib/journey.ts finishedDecision: settledDecision, plus (for a
   * bill of an ended Congress only) an enrolled concurrent resolution;
   * identical to settledDecision while no Congress has ended.
   */
  const rail = billRail(raw);
  const settled = rail.settled;
  /*
   * A BILL OF AN ENDED CONGRESS (stage 3 of the new-Congress work,
   * 2026-11-13; the owner's decision of Nov 12, 2026 to keep the 119th's bills
   * as an archive marked "ended"). Null for every bill until a Congress is on
   * the ended list (lib/congress.mjs, empty until the January 2027 switch), so
   * today every line below that reads it renders exactly what it did before.
   * When it is set, nothing on this page offers a call: a law and a decided
   * bill keep the record-only panel (a law adds the approved small line), and
   * everything else gets components/EndedPanel.tsx with the approved note.
   */
  const ended = rail.ended;
  const endedText = rail.endedKey ? t(rail.endedKey) : null;
  const settledDate = settledDecisionDate(bill);
  /* An adopted concurrent resolution: what it can and cannot do, printed
     under the outcome (lib/concurrent-explainer.ts). Null on everything
     else, including a concurrent resolution that failed. */
  const concurrentReading = adoptedConcurrentReading(bill);
  const settledOutcome = settled
    ? settledOutcomeText(t, settled, settledDate ? fmtDate(settledDate) : null)
    : null;
  const failedVote = rail.panel === 'call' ? lastFailedVote(bill) : null;
  const lastAttempt = failedVote
    ? t('bill.lastAttempt', {
        procedure: failedVote.procedure,
        chamber: failedVote.chamber === 'house' ? 'House' : 'Senate',
        tally: failedVote.tally ? 'yes' : 'none',
        yeas: failedVote.tally?.yeas ?? 0,
        nays: failedVote.tally?.nays ?? 0,
        // The same record date the settled panel prints: the status basis's
        // own date, never another action's (lib/settled-votes.ts).
        hasDate: settledDate ? 'yes' : 'none',
        date: settledDate ? fmtDate(settledDate) : '',
      })
    : null;
  /* "How your members voted", one group per vote in print order (the
     deciding vote first), each with its date formatted here for the locale. */
  const settledGroups = settled
    ? settledVoteGroups(bill, settled, votesForBill(id), votesCoverage().floor).map((g) => ({
        ...g,
        dateLabel: g.date ? fmtShort(g.date) : null,
      }))
    : [];

  /*
   * THE STATUS LABEL — this page's refinement on top of the shared gate.
   *
   * WHAT MOVED (N3, owner ruling 2026-08-11). Half of what this comment used
   * to justify now lives in `statusKeyFor` itself. That function took a status
   * and an action text and NO CLOCK, so it could say "this record is a
   * placement" but never "and that is still true today" — and it printed the
   * present-tense "On the floor calendar" on 305 of the corpus's 322 dated
   * placements whose own record had shown nothing for a median of 140 days.
   * It now takes `last_action_date` and answers a third key,
   * `floor_vote_stale` ("Placed on the calendar"): the same specific fact, in
   * the tense the date supports. Every surface gets that, not just this page.
   *
   * WHAT STAYS HERE, AND WHY. The floor-COPY table above (`FLOOR_COPY`) is a
   * different and stronger claim than a status key: it names a chamber and,
   * in the `pending` case, asserts that a vote is still ahead — a sentence
   * assembled from `floorPendingChamber`'s allow-list, which the shared gate
   * deliberately does not read (a status label is a category; the allow-list
   * is a claim about what happens next). So the page still prints its own
   * stronger label when the fresh floor gate found one, and falls back to the
   * shared key otherwise.
   *
   * The consequence, stated rather than hidden: /bills and the embeds print
   * "Floor activity" for a fresh PENDING bill while this page prints "Floor
   * vote pending". Both are true of the same record; this one is simply the
   * stronger of the two, and it is the one the crown promised. The placement
   * case no longer diverges at all — both surfaces now read the same clock.
   *
   * THE ANNOUNCED CASE (2026-08-12) is the same principle one rung up, and it
   * is the one that can differ MOST from the shared key: a bill the chamber has
   * scheduled usually derives `committee`, so the provenance line would read
   * "In committee" directly under a green band quoting the Senate's own program.
   * It prints "On the floor schedule" instead — a second fact from a second
   * document, not a louder reading of the first. The bill's own last-action date
   * still prints beside it, under its own label, so neither date is ever
   * mistaken for the other's.
   */
  const statusLabelKey = floorCopy
    ? floorCopy.status
    : statusKey === 'ended'
      ? // The approved long label ("Ended with the 119th Congress"); lists and
        // cards print the short one (`bills.status.ended`).
        'bill.ended.statusLong'
      : `bills.status.${statusKey}`;

  // The bigger question this bill is a vehicle of, if any — live and stale
  // moments only (lib/moments.ts owns that rule). Read-time, off the same
  // list /questions reads; on the overwhelming majority of bills this is empty
  // and the header renders exactly as it did before.
  const parentMoments = getMomentsForBill(id);
  // The coverage box is OFF site-wide (owner, 2026-11-25, "Remove it
  // everywhere for now"; lib/coverage-switch.ts): this is empty for every bill
  // while the switch is off. With it on, the box on a bill that is NOT part of
  // a Big Question is hidden when it would show only one side (owner,
  // 2026-11-13); lib/coverage.ts's coverageForBillPage owns that rule.
  const shownCoverage = coverageShownOnBillPage(coverage, parentMoments.length > 0);
  // The twins whose articles the box actually lists, as citations, so its
  // intro can say whose coverage it is (hard rule 4: "Coverage of this bill"
  // alone stops being true once a twin's article is listed).
  const shownTwins = shownCoverage.length > 0 ? coverageTwins : [];
  const twinCitations = shownTwins.map((s) => {
    const tw = getBill(s);
    if (tw) return formatCitation(tw.bill_type, tw.bill_number);
    const m = s.match(/^([a-z]+)-(\d+)-\d+$/);
    return m ? formatCitation(m[1], Number(m[2])) : s;
  });

  // One desk row per reading-column block: the read, the tracker and the share
  // row always; VoteRecord renders nothing when votesForBill is empty; the
  // call demo renders on the rail's say-so. Must match the JSX below.
  const deskRows = 3 + (votesForBill(id).length > 0 ? 1 : 0) + (rail.walkthrough ? 1 : 0);

  return (
    <>
      <JsonLd id="bill-jsonld" data={jsonLd} />

      <div className={WRAP}>
        <p className="pt-3">
          <Link
            href="/bills"
            className="inline-flex min-h-11 items-center gap-1.5 text-sm font-semibold text-go visited:text-go-deep hover:text-go-deep hover:underline"
          >
            <ArrowLeft className="h-4 w-4 flex-none" aria-hidden />
            {t('bill.allBills')}
          </Link>
        </p>

        {/* NOTE — the reference mockup also runs the "your five minutes"
            gauge here, above the h1. It is deliberately NOT on this page.
            Measured at 1440x900 against live data: it costs 92px of the
            first screen, and on a bill carrying the green band that pushed
            the call rail's top to y=860 against a 900px fold — 40px of a
            358px panel. Without it the rail lands at ~768 (the same number
            the reference measured for itself) and on a quiet bill at ~540.
            The first screen is the product, the gauge repeats a promise the
            homepage already makes, and the primitive has no responsive
            label mode, so four labels on a 358px phone track truncate to
            nothing. If it comes back, it belongs BELOW the h1. */}

        {/* BILL HEADER. Tight by design: the plain-language claim is the
            headline, the designation captions it, the AI label sits with the
            content it labels (above the fold at 390px), and 27 words of
            statute-speak that no first-time caller reads before deciding are
            folded into a disclosure.
            THE DOSSIER (layout pass 2026-11-28, round 2): the headline runs
            the full width from 80rem (it wrapped to five lines when it shared
            the row with the facts), and the record facts sit under it on one
            3px rule in the desk's two tracks: status, citation and sponsor
            over the reading column, with the AI label under them (round 4);
            the parent question and the official text over the rail. DOM order is the reading and tab
            order (left track, then right). Below 62rem it is one column in
            the same order and looks as it did before the pass. The header's
            first <p> is still the status line. */}
        <header className="pt-4 pb-4">
          <h1 className="max-w-[24ch] text-h1-bill font-extrabold text-ink xl:max-w-none">{displayTitle}</h1>
          <div
            className={`mt-3 max-w-read border-t-[3px] border-ink pt-3 min-[62rem]:grid min-[62rem]:max-w-none ${DESK_COLS} min-[62rem]:items-start`}
          >
            {/* Descends from the PROVENANCE RITUAL (2026-08 design pick C1):
                the same facts in the same order — record, status, latest
                action, the AI label — now as three marks instead of one run of
                tracked capitals. Status routes through statusKeyFor — the label
                can never outrun the record — except where the fresh floor gate
                above has already read a stronger, dated fact out of that same
                record, in which case it prints THAT (see statusLabelKey). */}
            {/* THE CREDIBILITY BLOCK (B6, 2026-09-24) — three marks, no more:
                one STATUS chip, one DATE line, one AI mark. It replaces a
                four-line run of tracked capitals (citation · congress · status
                · latest action · AI label) plus a short-title line and topic
                chips, which at 390px pushed the decode below the fold. Nothing
                it says changed: the status still routes through statusLabelKey
                (statusKeyFor, or the fresh floor gate's stronger fact), the date
                is the record's own last action, and the AI line is funnel
                invariant I1's `bill.aiLabel`, verbatim, at first contact. The
                congress, the short title and the topics moved into the
                official-text disclosure below, unchanged.
                The status and the date share the header's FIRST <p> on purpose:
                tests/freshness.spec.ts reads the status off `main header p`.
                One plain line joined it on 2026-09-27 — the sponsor, under the
                citation (SY-33) — as its own <p>, so that first <p> is unchanged.
                Since round 2 of the layout pass (2026-11-28) the rule sits on
                the facts wrapper above, so it spans both tracks on the desk;
                since round 4 the AI mark closes the left track, at the left
                edge under the headline it labels. On a phone nothing moved. */}
            <div className="min-w-0">
              <p>
                <Chip tone="status">{t(statusLabelKey)}</Chip>
                <span className="mt-2 block text-sm text-ink-2 tabular-nums">
                  <span className="font-semibold text-ink">{citation}</span>
                  {/* WHAT KIND OF MEASURE (owner, 2026-09-29: "What is a
                      concurrent resolution? Add to glossary."). On a concurrent
                      resolution the citation is captioned with the glossary's
                      own term, which opens its definition in place — adopted,
                      rejected or pending alike, so a reader of H.Con.Res. 89
                      or 38 learns what kind of measure failed. */}
                  {isConcurrentResolution(bill) && (
                    <>
                      <span aria-hidden> · </span>
                      <span data-measure-kind="concurrent-resolution">
                        <GlossaryTerm id="concurrent-resolution" />
                      </span>
                    </>
                  )}
                  {bill.last_action_date && (
                    <>
                      <span aria-hidden> · </span>
                      <span>
                        {t('bill.lastAction')}{' '}
                        <time dateTime={bill.last_action_date}>
                          {fmtShort(bill.last_action_date)}
                        </time>
                      </span>
                    </>
                  )}
                </span>
              </p>
              {/* THE SPONSOR, under the citation (audit 2026-09-27, SY-33):
                  name · seat · state, the member page's own chunks minus the
                  party, linked to /reps/[bioguide] when that page exists — a
                  sponsor who has left Congress is named without a link rather
                  than linked to a 404. The link is a full 44px target. */}
              {sponsor && (
                <p className="text-sm text-ink-2" data-sponsor={sponsor.bioguide}>
                  {t.rich('bill.sponsorLine', {
                    name: sponsor.name,
                    role: t(`reps.${repRoleKey(sponsor)}`),
                    state: sponsor.state,
                    who: (chunks) =>
                      sponsor.hasPage ? (
                        <Link
                          href={`/reps/${sponsor.bioguide}`}
                          className="inline-flex min-h-11 items-center font-semibold text-ink underline decoration-line-strong underline-offset-4 hover:decoration-ink"
                        >
                          {chunks}
                        </Link>
                      ) : (
                        <span className="font-semibold text-ink">{chunks}</span>
                      ),
                  })}
                </p>
              )}
              {/* The AI mark closes the left track (2026-11-28, round 4): on
                  the left edge with the headline's facts, under the headline it
                  labels, in the same DOM place it held before the layout pass,
                  so a phone reads status, sponsor, AI label as it always did. */}
              {hasDecode && (
                <Chip tone="ai" marker={t('bill.aiMarker')} className="mt-2">
                  {t('bill.aiLabel')}
                </Chip>
              )}
            </div>
            <div className="min-w-0">
              {/* PART OF A BIGGER QUESTION (repositioning spec §7.2). Until now
                  a bill page said nothing about the Moment it is a vehicle of —
                  the link existed in one direction only. It lands here, after
                  the chips and above the statute-speak, because it is context
                  for the claim in the h1, not a task.
                  Quiet on purpose: a hairline rule and an ink link, never green.
                  Green is the call, and this page already spends its one green
                  affordance on the rail; a second one competing for the eye
                  would make the reader choose between reading and calling. */}
              {parentMoments.length > 0 && (
                <ul className="mt-2 max-w-read border-t border-line pt-1 min-[62rem]:max-w-none min-[62rem]:first:mt-0 min-[62rem]:first:border-t-0 min-[62rem]:first:pt-0">
                  {parentMoments.map((m) => (
                    <li key={m.id}>
                      <Link
                        href={`/questions/${m.id}`}
                        className="inline-flex min-h-11 items-center text-sm font-semibold text-ink underline decoration-line-strong underline-offset-4 hover:decoration-ink"
                      >
                        {t('moments.partOf', { name: locale === 'es' ? m.name.es : m.name.en })}
                      </Link>
                    </li>
                  ))}
                </ul>
              )}
              <details className="group mt-2 max-w-read min-[62rem]:max-w-none min-[62rem]:first:mt-0">
                <summary className="inline-flex min-h-11 cursor-pointer list-none items-center gap-2 text-sm font-semibold text-ink hover:text-go-deep [&::-webkit-details-marker]:hidden">
                  <span
                    aria-hidden
                    className="inline-flex h-5 w-5 flex-none items-center justify-center rounded-stamp border-[1.5px] border-ink text-xs font-extrabold leading-none"
                  >
                    <span className="group-open:hidden">+</span>
                    <span className="hidden group-open:inline">{'–'}</span>
                  </span>
                  {t('bill.officialDisclosure')}
                </summary>
                <div className="space-y-2 pb-2 text-sm text-ink-2">
                  <p>
                    <b className="font-semibold text-ink">{t('bill.officialTitle')}:</b> {bill.title}
                  </p>
                  {bill.short_title && (
                    <p>
                      <b className="font-semibold text-ink">{t('bill.shortTitleLabel')}:</b>{' '}
                      {`“${bill.short_title}”`}
                    </p>
                  )}
                  <p>{t('bill.congressLabel', { congress: bill.congress_number })}</p>
                  {/* Topics as plain words, not chips: on this page a chip means
                      status, and there is exactly one. */}
                  {(bill.issue_tags ?? []).length > 0 && (
                    <p>
                      <b className="font-semibold text-ink">{t('bill.topicsLabel')}:</b>{' '}
                      {(bill.issue_tags ?? [])
                        .slice(0, 2)
                        .map((tag) => t(`categories.${tag}`))
                        .join(' · ')}
                    </p>
                  )}
                  {bill.introduced_date && (
                    <p className="tabular-nums">
                      <b className="font-semibold text-ink">{t('bill.introduced')}:</b>{' '}
                      <time dateTime={bill.introduced_date}>{fmtDate(bill.introduced_date)}</time>
                    </p>
                  )}
                  {bill.congress_gov_url && (
                    <a
                      href={bill.congress_gov_url}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex min-h-11 items-center gap-1.5 font-semibold text-go underline visited:text-go-deep hover:text-go-deep"
                    >
                      {t('bill.viewOfficial')}
                      <ExternalLink className="h-4 w-4 flex-none" aria-hidden />
                    </a>
                  )}
                </div>
              </details>
            </div>
          </div>
        </header>
      </div>

      {/* THE ONE LOUD, DATA-GATED BAND. Full-bleed, so it is a direct child
          of the full-width main and NOT of the max-width wrapper. It sits
          under the h1 rather than over it so the outline still opens on the
          bill's own name. With no live dated floor fact — the chamber's own
          schedule, a placement, OR a pending vote — this element does not
          exist and the page is all paper. Still exactly one band, and it
          prints whichever of the three facts the gate above actually read.

          ONE SLOT, TWO THINGS THAT CAN STAND IN IT (2026-08-15). When the
          fact's chamber is not meeting, the loud band stands down and the
          ruled note takes its place — never both, and never a second
          full-bleed ground. The note renders nothing at all when the file
          names no next meeting for that chamber, which is the honest empty
          state and leaves the page all paper. */}
      {floorCopy && floorBand && floorBand.suspended && (
        <FloorRecessNote chamber={floorBand.chamber} />
      )}
      {floorCopy && floorBand && !floorBand.suspended && (
        <FloorVotePanel
          status={bill.status}
          /* The kind is what exempts an ANNOUNCED bill from the panel's own
             status gate — the derived status of a measure that has reached the
             floor is `committee`, and gating on it is the seam this closed. */
          kind={floorBand.kind}
          /* The announcement's own publication day on `announced`, the bill's
             action date otherwise. `billFloorBand` picked it; nothing here
             re-derives it, and neither is a scheduled-vote date. */
          dateLabel={fmtShort(floorBand.date)}
          /* THE CHAMBER'S OWN SENTENCE, quoted with its attribution — the same
             block the crown renders, from the same fields (see
             components/FloorEvidence.tsx). English verbatim in both locales. */
          evidence={
            announcement ? (
              <FloorEvidence
                announcement={{
                  quote: announcement.quote,
                  url: announcement.url,
                  published: announcement.published,
                  covers: announcement.covers,
                  coversLabel: announcement.covers_label ?? null,
                  source: announcement.source,
                }}
                checkedAt={floorSignalsCheckedAt()}
              />
            ) : undefined
          }
          calendarLabel={t(floorCopy.chip)}
          identifier={citation}
          headline={t(floorCopy.headline)}
          href="#act"
          ctaLabel={t('bill.floor.cta')}
          /* One meta row, one or two sentences. The footnote is the announced
             row's own (see FLOOR_COPY) and rides the same line rather than
             opening a second block: it is a qualification of the sentence
             before it, not a new claim. */
          meta={
            floorCopy.footnote ? `${t(floorCopy.meta)} ${t(floorCopy.footnote)}` : t(floorCopy.meta)
          }
        />
      )}

      <div className={`${WRAP} pb-12`}>
        {/* THE DESK: reading column + call rail. The rail spans every row, so
            a sticky item is not confined to row 1 and holds to the page foot.
            DESK_COLS since 2026-11-28: a 608 reading track and a rail that
            takes the rest (544 at the full shell, never under 360).
            THE ROWS ARE EXPLICIT (round 2, 2026-11-28): `row-span-full` is
            `grid-row: 1 / -1`, and -1 counts from the end of the EXPLICIT
            grid, so with no row template the rail spanned row 1 only and its
            sticky panel scrolled away with the end of the decode, leaving the
            rail blank beside the tracker and the votes. DESK_ROWS declares one
            auto row per reading-column block, so the rail really spans them
            all. Below 62rem the column stays 528 wide, as before the pass. */}
        <div className={`grid max-w-read gap-8 pt-6 min-[62rem]:max-w-none ${DESK_COLS} ${DESK_ROWS[deskRows]} min-[62rem]:items-start min-[62rem]:gap-y-8`}>
          {/* data-read-zone: FloatingCallButton stands down while any of the
              decoded answer is on screen, so it never sits over the text the
              page exists to deliver (2026-09-27 audit, SY-07). */}
          <section
            aria-labelledby="decoded"
            data-read-zone
            className="min-w-0 min-[62rem]:col-start-1 min-[62rem]:row-start-1"
          >
            {/* Records this bill in the visitor's own reading history
                (localStorage, this device only). Renders no markup — see
                components/ReadReceipt.tsx. */}
            <ReadReceipt slug={id} label={recordLabel} labels={recordLabels} />
            <div className="border-t-[3px] border-ink pt-4">
              <h2 id="decoded" className="text-h2 font-extrabold text-ink">
                {t('bill.decoded')}
              </h2>
            </div>
            {hasDecode ? (
              <>
                <p className="mt-3 text-sm text-ink-2">{t('bill.aiLede')}</p>
                <TldrStrip bill={bill} />
                <DecodedSections bill={bill} />
                <p className="mt-6 text-sm text-ink-2">{t('bill.aiDisclaimer')}</p>
                {/* WHICH TEXT THIS DECODE READ (audit 2026-09-27, SY-25): the
                    version name is Congress.gov's own label, English verbatim
                    on /es with lang="en" (ruling V4), and the date is that
                    version's. Unstamped decodes print neither line. The second
                    line appears only when the record shows changes to the
                    bill after that text's day: a stored roll call agreeing to
                    an amendment to it (amendedSince), or a committee ordering
                    it reported with changes (amendedInCommitteeSince). Never
                    both: changedSince keeps the newer, so it stays one line. */}
                {source && (
                  <p className="mt-1 text-sm text-ink-2" data-decode-source={source.date ?? 'undated'}>
                    {t.rich(source.date ? 'bill.decodedFromVersion' : 'bill.decodedFromVersionUndated', {
                      version: source.version,
                      date: source.date ? fmtShort(source.date) : '',
                      v: (chunks) => <span lang="en">{chunks}</span>,
                    })}
                  </p>
                )}
                {changedAfter?.kind === 'floor' && (
                  <p className="mt-1 text-sm text-ink-2" data-decode-amended={changedAfter.date}>
                    {t('bill.decodedAmendedSince', {
                      chamber: changedAfter.chamber,
                      date: fmtShort(changedAfter.date),
                    })}
                  </p>
                )}
                {changedAfter?.kind === 'committee' && (
                  <p className="mt-1 text-sm text-ink-2" data-decode-committee-amended={changedAfter.date}>
                    {t('bill.decodedCommitteeChangedSince', { date: fmtShort(changedAfter.date) })}
                  </p>
                )}
                {/* Its own line and a full 44px target (a11y sweep,
                    2026-09-24): it trailed the disclaimer inline, wrapped to
                    two lines at 390px and measured 39px tall. It is the
                    verification step the sentence above asks for, not a
                    word inside it, so the inline exemption never fit. */}
                {bill.congress_gov_url && (
                  <a
                    href={bill.congress_gov_url}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="mt-1 inline-flex min-h-11 items-center gap-1.5 text-sm font-semibold text-go underline visited:text-go-deep hover:text-go-deep"
                  >
                    {t('bill.viewOfficial')}
                    <ExternalLink className="h-4 w-4 flex-none" aria-hidden />
                  </a>
                )}
              </>
            ) : (
              <p className="mt-3 text-ink-2">{t('bills.decodedPending')}</p>
            )}
          </section>

          {/* THE CALL RAIL. Sticky across every row on the desk; in flow, in
              the read → pick → edit → call order, below it. On a settled
              bill the record-only panel stands in the same place. */}
          {rail.panel === 'settled' && settled && settledOutcome ? (
            <div className="min-w-0 min-[62rem]:sticky min-[62rem]:top-4 min-[62rem]:col-start-2 min-[62rem]:row-span-full min-[62rem]:self-start">
              <SettledPanel
                outcome={settledOutcome}
                kind={settled.kind}
                groups={settledGroups}
                floorLabel={fmtDate(votesCoverage().floor)}
                explainer={
                  concurrentReading ? (
                    <ConcurrentExplainer reading={concurrentReading} />
                  ) : ended?.kind === 'law' ? (
                    // The approved small line under "This is law." for a law
                    // of an ended Congress.
                    <p className="max-w-note text-sm text-ink-2" data-ended-law-line="">
                      {t('bill.ended.lawLine')}
                    </p>
                  ) : undefined
                }
              />
            </div>
          ) : rail.panel === 'ended' && ended && endedText ? (
            <div className="min-w-0 min-[62rem]:sticky min-[62rem]:top-4 min-[62rem]:col-start-2 min-[62rem]:row-span-full min-[62rem]:self-start">
              <EndedPanel kind={ended.kind === 'presented' ? 'presented' : 'ended'} text={endedText} />
            </div>
          ) : rail.panel === 'call' ? (
            /* The call panel only on the rail's own say-so: a settled or
               ended bill whose panel text failed to resolve renders no panel
               rather than fall through to a call (tests/bill-rail.unit.spec.ts). */
            <div className="min-w-0 min-[62rem]:sticky min-[62rem]:top-4 min-[62rem]:col-start-2 min-[62rem]:row-span-full min-[62rem]:flex min-[62rem]:max-h-[calc(100dvh-2rem)] min-[62rem]:self-start">
              <ActionPanel
                slug={id}
                identifier={citation}
                title={bill.ai_headline ?? bill.short_title ?? bill.title}
                recordLabels={recordLabels}
                liveTarget={liveTarget}
                lastAttempt={lastAttempt}
              />
            </div>
          ) : null}

          {/* THE STATUS TRACKER, below the reading column: it describes the
              bill's history, and the decode and the call are the job. The
              stamp straddles its closing rule and certifies the dates inside
              it — and it is the only place the sync date is printed. */}
          <section aria-labelledby="journey-h" className="relative min-[62rem]:col-start-1">
            {/* On the desk it opens the way "In plain words" does: the 3px rule
                and the h2 size, so the reading column has one section
                treatment (round 4). A phone keeps the smaller, unruled head. */}
            <div className="min-[62rem]:border-t-[3px] min-[62rem]:border-ink min-[62rem]:pt-4">
              <h2 id="journey-h" className="text-h3 font-extrabold text-ink min-[62rem]:text-h2">
                {t('bill.sec.journey')}
              </h2>
            </div>
            <div
              role="group"
              aria-label={t('bill.trackerLabel')}
              className="mt-4 rounded-control border-2 border-ink px-4 pt-4 pb-12"
            >
              <BillJourney
                /* The same session reading and announcement the floor band
                   reads: while the chamber the sentence names is not meeting,
                   it takes its stale variant (lib/journey.ts JourneySession). */
                journey={deriveJourney(bill, undefined, journeySessionFrom(rung, (c) => chamberSession(c)))}
                /* An ended bill's "Right now:" says it ended (or, passed by
                   both chambers, that the record does not yet show what the
                   president did), never a stage it can no longer move from. */
                endedLine={
                  endedText
                    ? ended?.kind === 'presented'
                      ? endedText
                      : t('bill.ended.statusLong')
                    : // An ended, enrolled concurrent resolution: the stepper's
                      // live sentence says the record does not show whether
                      // the versions match; the panel's outcome says it does.
                      endedAdoption(bill) && settledOutcome
                      ? settledOutcome
                      : undefined
                }
                introducedLabel={bill.introduced_date ? fmtShort(bill.introduced_date) : undefined}
                currentLabel={
                  bill.last_action_date ? fmtShort(bill.last_action_date) : undefined
                }
              />
              {bill.last_action_date && (
                <p className="mt-3 max-w-note text-sm text-ink-2">
                  <span className="font-semibold text-ink">{t('bill.lastAction')}:</span>{' '}
                  <time dateTime={bill.last_action_date} className="tabular-nums">
                    {fmtDate(bill.last_action_date)}
                  </time>
                  {bill.last_action_text && <>{` — ${bill.last_action_text}`}</>}
                  {/* R2: this page urges a call — the staleness caveat
                      continues the tracker's own sentence, client-side. */}
                  <StalenessNote checkedAt={checkedAt} />
                </p>
              )}
            </div>
            <Stamp
              label={t('bill.stampLabel')}
              dateLabel={fmtStamp(checkedAt)}
              srLabel={dataAsOf}
            />
          </section>

          {/* On a settled bill the "your members" strip is in the panel. */}
          <VoteRecord billId={id} className="min-[62rem]:col-start-1" delegation={!settled} />

          {/* For the hesitant: what a call actually looks like, on demand,
              collapsed so it never displaces the rail. Not on a settled bill,
              which has no call to show. */}
          {rail.walkthrough && (
            <div className="min-[62rem]:col-start-1">
              <WalkthroughDisclosure />
            </div>
          )}

          {/* Pass the page along — a quiet utility after the whole task. */}
          <div className="min-[62rem]:col-start-1">
            <SharePanel url={shareUrl} text={shareText} />
          </div>
        </div>

        {/* Read — how the bill is being covered (third-party articles + lean).
            NOT MOUNTED while lib/coverage-switch.ts's COVERAGE_BOX_ON is false
            (owner, 2026-11-25, "Remove it everywhere for now"): no heading,
            no list, no lean label, no note, no anchor.
            `checkedAt` is when the news sweep last LOOKED at this bill, read
            here rather than inside the client component so data/coverage.json
            never reaches the browser. It is a different clock from the "Data
            as of" stamp above (the Congress.gov bill sync) and from the
            article dates below (the press) — three clocks, three labels. */}
        {COVERAGE_BOX_ON && (
          <CoverageSection
            articles={shownCoverage}
            tier={coverageTier(shownCoverage)}
            checkedAt={coverageCheckedAtWithTwins(id, shownTwins)}
            twinCitations={twinCitations}
          />
        )}
      </div>

      {/* Keeps the call reachable past the read; yields whenever the rail is
          on screen AND whenever the decoded answer is (SY-07 — it used to sit
          over three lines of it on every phone screen). On the desk that is
          the whole grid — but the coverage section (when its switch is on)
          and the footer sit OUTSIDE it, so the rail scrolls away at the page foot and this is what
          carries the call the rest of the way. Measured, not assumed:
          tests/call-action.spec.ts and tests/bill-call-rail.spec.ts. */}
      {rail.floatingCall && <FloatingCallButton />}
    </>
  );
}

/** The record-only panel's outcome sentence (lib/journey.ts `settledDecision`):
 *  the deciding chamber, the record's tally and the action's date, in one
 *  sentence, before the panel lists anyone (owner, 2026-09-28). On a
 *  rejection the tally prints only when the stepper kept it — see
 *  deriveJourney's rejected-passage branch. `date` is the record's own date
 *  for that action (lib/settled-votes.ts `settledDecisionDate`), already
 *  formatted; null leaves the date out rather than borrow another action's. */
function settledOutcomeText(
  t: Awaited<ReturnType<typeof getTranslations>>,
  settled: SettledDecision,
  date: string | null
): string {
  const when = { hasDate: date ? 'yes' : 'none', date: date ?? '' };
  switch (settled.kind) {
    case 'law':
      return t('bill.settled.law');
    case 'rejected':
      return t('bill.settled.rejected', {
        chamber: settled.chamber === 'house' ? 'House' : 'Senate',
        tally: settled.tally ? 'yes' : 'none',
        yeas: settled.tally?.yeas ?? 0,
        nays: settled.tally?.nays ?? 0,
        ...when,
      });
    case 'adopted':
      // A concurrent resolution both chambers agreed to in one form: never
      // "This is law". `date` is the second chamber's agreement, the status
      // basis's own date. Each chamber's tally prints in its vote group.
      return t('bill.settled.adopted', when);
  }
}
