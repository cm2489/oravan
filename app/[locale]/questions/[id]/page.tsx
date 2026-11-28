import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { ExternalLink } from 'lucide-react';
import { setRequestLocale, getTranslations, getFormatter } from 'next-intl/server';
import { Link } from '@/i18n/navigation';
import { settledDecision, statusKeyFor } from '@/lib/journey';
import { calendarMarkSuspended } from '@/lib/floor-session';
import { routing } from '@/i18n/routing';
import { ActionPanel } from '@/components/ActionPanel';
import { CALL_PANEL_ANCHOR, STILL_OPEN_ID, questionHasPanel } from '@/lib/call-tab';
import { billCallPanelProps } from '@/lib/bill-call-panel';
import { settledDecisionDate } from '@/lib/settled-votes';
import { settledOutcomeSentence, statusWord } from '@/lib/status-word';
import { MomentQuietNote } from '@/components/MomentQuietNote';
import { ReaderQuestions } from '@/components/ReaderQuestions';
import { readerQuestionsFor } from '@/lib/reader-questions';
import { MomentRecordRow } from '@/components/MomentRecordRow';
import { MomentStatusDate, MomentStatusLine } from '@/components/MomentStatusLine';
import { MomentStillOpenRail } from '@/components/MomentStillOpenRail';
import { MomentTimeline, type TimelineVehicle } from '@/components/MomentTimeline';
import { MomentNominationCard } from '@/components/MomentNominationCard';
import { MomentVehicleCard } from '@/components/MomentVehicleCard';
import { ConcurrentExplainer } from '@/components/ConcurrentExplainer';
import { StalenessNote } from '@/components/StalenessNote';
import { QuestionGlance } from '@/components/QuestionGlance';
import { questionGlance } from '@/lib/question-glance';
import { Chip } from '@/components/system';
import { getBill, localizeBill } from '@/lib/core';
// Imported DIRECTLY, never through the lib/core barrel — that module's header
// forbids the barrel so no bundle pays for data/nominations.json (~520 KB) by
// accident. This page renders one, so it pays for it deliberately.
import { getNomination } from '@/lib/core/nominations';
import { coverageShownOnBillPage, getCoverageWithTwins, normalizeSource } from '@/lib/coverage';
import { formatCitation } from '@/lib/format';
import { adoptedConcurrentReading } from '@/lib/concurrent-explainer';
import { dataAsOfString, getFreshness } from '@/lib/freshness';
import { hreflangAlternates } from '@/lib/hreflang';
import { DESK_COLS } from '@/lib/layout';
import {
  RENDER_DAY_CAP,
  VERBATIM_MODE,
  getCurrentSummary,
  getRevisions,
  isAiSummary,
} from '@/lib/moment-updates';
import {
  QUALIFYING_SIGNAL_TYPES,
  getLiveMoments,
  getMoment,
  getMoments,
  getMomentsForBill,
  lastReviewedDay,
  vehicleKind,
} from '@/lib/moments';
import {
  bothNoteKey,
  linkHost,
  momentDek,
  questionVehicles,
  revisionReasons,
  vehicleCtaHref,
  type QuestionVehicle,
} from '@/lib/moments-ui';
import { questionStatus } from '@/lib/moment-status.mjs';
import { LIVE_CAP } from '@/lib/moments-gate.mjs';

const localeText = (l: { en: string; es: string }, locale: string): string =>
  locale === 'es' ? l.es : l.en;

/* Content links are green — green means GO, and a link goes somewhere.
   Navigation chrome (the crumb) stays ink, per the color law's split. */
const CONTENT_LINK =
  'inline-flex min-h-11 items-center gap-2 font-bold text-go underline transition-colors hover:text-go-deep';

/*
 * THE PAGE'S ONE WRAPPER — the site shell every other route sits on (layout
 * pass 2026-11-28): 78rem, so 1248 − 32 = 1216 of content at 1280 and up, and
 * the window less 32 below that. This page used to be a centered max-w-3xl
 * article; adopting the site's two-panel shell is what puts the vehicles
 * beside the narrative instead of a screen below it.
 */
const WRAP = 'mx-auto w-full max-w-page px-4';

/*
 * THE DESK — the site's one desk string (DESK_COLS, lib/layout.ts), written
 * for the bill, nomination, question and /call pages: one reading track of up to
 * 38rem and a rail that takes the rest, never under 22.5rem, opening at the
 * site's 62rem breakpoint with a 4rem gutter. At 1216: 608 | 64 | 544. At a
 * 992 window (960 of content): 536 | 64 | 360. Below 62rem the desk is one
 * column, held to the same 38rem. No new breakpoint.
 *
 * THREE BLOCKS, IN READING ORDER (wireframes v2, 2026-09-29). Source order
 * is the phone's reading order, and the rail has to sit in the MIDDLE of it:
 *
 *   LEAD   what Congress is deciding, reader questions, then the bills
 *          (col 1, row 1);
 *   RAIL   the call — the bill page's own call panel on a one-bill question
 *          ("the panel right after the decoded answer", question-single),
 *          or the desk-only "Still open to a call" list on a several-bills
 *          question;
 *   REST   where it stands, what's moved, why this question exists, then
 *          how Big Questions get made and the lifecycle note.
 *
 * So on a phone the panel follows the question's answer and its bill
 * directly, as it follows the decode on a bill page (rule 8). The desk-only
 * list is display: none on a phone, so it sits in the source right after
 * "deciding", beside which it stands on the desk.
 *
 * WITH THE PANEL, WHERE THE RAIL AND THE REST GO DEPENDS ON THE WIDTH (layout
 * pass 2026-11-28). RAIL and REST share one wrapper (SIDE, in the JSX below).
 * Without a panel the desk runs in rows from 80rem instead: see `place`, in
 * the page function, for that layout.
 *
 *   62rem to 1279  the wrapper is `display: contents`, so RAIL and REST are
 *                  grid items exactly as before: RAIL in col 2, rows 1–2,
 *                  sticky beside the whole column; REST in col 1, row 2.
 *                  The rail here can be as narrow as 360, too narrow for
 *                  "Where it stands" to read well, so REST stays in col 1.
 *   80rem and up   the wrapper is col 2, row 1: RAIL on top (not sticky,
 *                  still capped at the window's height and scrolling inside
 *                  itself), then REST below it, its prose at 528 inside 544.
 *                  Both columns carry content the whole way down the page,
 *                  where before col 2 was a short rail beside a long column.
 *
 * WHY THE RAIL SPANS TWO NAMED ROWS AND NOT `row-span-full` (62rem to 1279).
 * `grid-row: 1 / -1` resolves against the EXPLICIT grid, which is empty when
 * the rows are implicit, so it would collapse to row 1 and the sticky box
 * could never travel past the lead. `row-start-1 row-span-2` names both rows.
 * What rides in the rail is always short beside the column — the panel and
 * the desk list are both capped at the window's height and scroll inside
 * themselves, as the panel does on the bill page — so the rail never pushes a
 * row taller than its column content, and no gap opens in the column.
 *
 * NO ROW GAP. Every section keeps its own `mt-8` rhythm, exactly as when the
 * column was one child; a row gap would add to it between LEAD and REST. The
 * panel carries its own `mt-8` on a phone for the same reason.
 */
const DESK = `grid max-w-desk min-[62rem]:max-w-none ${DESK_COLS} min-[62rem]:items-start`;

/* The panel's place on the desk from 62rem to 1279: column 2, both rows,
   sticky 1rem from the top of the window (the bill page's `sticky top-4
   self-start`). From 80rem it sits at the top of the SIDE wrapper and is not
   sticky, so `sticky` stops at `max-xl`; the placement utilities do nothing
   there, because the wrapper is not a grid. */
const RAIL =
  'min-w-0 min-[62rem]:max-xl:sticky min-[62rem]:top-4 min-[62rem]:col-start-2 min-[62rem]:row-start-1 min-[62rem]:row-span-2 min-[62rem]:self-start';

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
  return routing.locales.flatMap((locale) => getMoments().map((m) => ({ locale, id: m.id })));
}

export async function generateMetadata({
  params,
}: {
  params: Promise<{ locale: string; id: string }>;
}): Promise<Metadata> {
  const { locale, id } = await params;
  const moment = getMoment(id);
  if (!moment || moment.state === 'retired') return {};
  const title = localeText(moment.name, locale);
  const description = momentDek(localeText(moment.summary, locale));
  return {
    title,
    description,
    alternates: hreflangAlternates(locale, `/questions/${id}`),
    openGraph: {
      title,
      description,
      siteName: 'Oravan',
      type: 'website',
      locale: locale === 'es' ? 'es_ES' : 'en_US',
      alternateLocale: locale === 'es' ? 'en_US' : 'es_ES',
    },
    // summary_large_image is TRUE again (Wave B ruling #3, 2026-08-04): the
    // per-question OG card ships beside this file — the same commit that
    // makes the claim makes it honest.
    twitter: { card: 'summary_large_image' },
  };
}

export default async function MomentPage({
  params,
}: {
  params: Promise<{ locale: string; id: string }>;
}) {
  const { locale, id } = await params;
  setRequestLocale(locale);
  const moment = getMoment(id);
  // A retired moment (a stored owner decision, spec §4.3) is off every
  // index AND off this page — the same 404 treatment as an unknown id,
  // since Next has no built-in 410 primitive to reach for here.
  if (!moment || moment.state === 'retired') notFound();

  const t = await getTranslations();
  const format = await getFormatter();
  // `review_by` is a date-only string — format in UTC or it reads a day early
  // for every viewer west of Greenwich.
  const fmtDate = (d: string) =>
    format.dateTime(new Date(d), { year: 'numeric', month: 'long', day: 'numeric', timeZone: 'UTC' });
  const dataAsOf = await dataAsOfString(locale);
  const freshness = getFreshness();

  const name = localeText(moment.name, locale);
  const summary = localeText(moment.summary, locale);
  const isSettled = moment.state === 'settled';

  // Same count, same predicate, as /questions and the homepage band: live AND
  // past-review (lib/moments.ts getLiveMoments — review dates no longer hide).
  const liveCount = getLiveMoments().length;

  /*
   * WHERE IT STANDS, FROM THE RECORD (Big Questions v2, 2026-09-24). One line
   * per vehicle and one for the question, derived at build time from each
   * vehicle's corpus record through lib/moment-status.mjs — no model, no
   * prose written at open time, so nothing here carries the AI chip: it is the
   * record, mapped to fixed copy. The question's line is its most advanced
   * LIVE vehicle's. When
   * every vehicle has reached the end of its path the question is in
   * EXPLAINER mode: it stays up, the cards read as what happened, and no card
   * promises a call about a finished vehicle (each card's CTA below asks its
   * own line's `terminal`).
   */
  const vehicles = questionVehicles(moment);
  const { mode: statusMode, lead } = questionStatus(vehicles.map((s) => s.line));
  const explainer = statusMode === 'explainer';
  // "At a glance" (components/QuestionGlance.tsx): one lead bill, read from
  // the record. It carries the page's data date, and it stands in for the
  // question's status line below whenever both would print the same line.
  const glance = questionGlance(vehicles, lead);
  // When the question's own line is about a different bill than the box's
  // (Iran war powers: H.Con.Res. 93 failed Nov 19, while the box leads with
  // the open S.J.Res. 181), the line names its bill first, with its date, so
  // the page never prints two status sentences in a row without the bill
  // each one is about (review of 2026-11-22). Same bill: the box alone.
  const leadSubject = (() => {
    if (!glance || !lead) return null;
    const v = vehicles.find((x) => x.line === lead);
    if (!v) return null;
    if (v.kind === 'nomination') {
      const n = getNomination(v.vehicle.slug);
      return n ? { label: n.citation, href: `/nominations/${v.vehicle.slug}` } : null;
    }
    const b = getBill(v.vehicle.slug);
    return b ? { label: formatCitation(b.bill_type, b.bill_number), href: `/bills/${v.vehicle.slug}` } : null;
  })();

  // ── The live layer (v2 spec §7) ────────────────────────────────────────
  const summaryRevision = getCurrentSummary(id);
  const revisions = getRevisions(id);
  // The revision disclosure lists the PRIOR revisions; with only one on file
  // there is no history to disclose and the <details> never renders.
  const priorRevisions = revisions.slice(0, -1).reverse();

  // AI labeling is DATA-GATED here the way MomentTimeline gates it: the chip
  // appears only when a model actually wrote the sentence it stands over
  // (pre-launch audit 2026-07-25, constitution-08 — the seed revisions are
  // stamped `hand-authored`, and a chip over human text is over-labeling,
  // which erodes the label exactly as under-labeling does).
  //
  // The CURRENT summary decides the chip and the disclaimer, because both sit
  // directly above and below the passage they describe (first contact). The
  // history is checked separately so that a hand-authored current summary
  // over an AI history still labels the AI text — no summary a model wrote
  // ever renders unlabeled.
  const currentIsAi = summaryRevision ? isAiSummary(summaryRevision) : false;
  const historyIsAi = priorRevisions.some(isAiSummary);

  /*
   * WHAT THE GRID IS CALLED, AND WHAT IT PROMISES.
   *
   * "The bills" and its lede ("Each opens the full plain-language decode…")
   * are both false over a nomination: it is not a bill, and it carries no
   * decode by design (lib/nomination-script.ts's header). A single neutral
   * word for both would have been the easy fix and the wrong one — this
   * product names things concretely, and "the vehicles" is repo jargon no
   * reader outside this file uses.
   *
   * So the heading and its lede are chosen by what the moment actually holds,
   * the same three-way MomentCard's count line uses and for the same reason:
   * a mixed moment has no true short sentence that names only one kind.
   *
   * WHAT EACH LEDE MAY PROMISE (2026-08-06). All three say a card opens a
   * record, which is true of every card of either kind. Only the CALL FLOW is
   * conditional, and only on a nomination: the Senate has finished with one,
   * or its record never described it, and the page behind that card is a rail
   * reading "No call to make" — `nominationHasCallScript`, app/api/script's
   * own 422 refusal conjunction (lib/journey.ts), is the predicate for it, and
   * `nominationCtaKey` below asks the same one per card.
   *
   *   - `vehiclesLede` (bill-only) promises the call flow flat, and may only
   *     while every bill in the set still has a decision open. Since
   *     2026-09-28 (owner, Q9 "a") a settled bill's page shows a record-only
   *     panel with no call, so a set holding one prints
   *     `vehiclesLedeSomeSettled`, which carries the condition — the same
   *     one-"no" question `bothNoteKey` asks for the note under the grid.
   *   - `vehiclesLedeNominations` and `vehiclesLedeMixed` carry the condition.
   *     The mixed one said "Each opens the record and the call flow" until
   *     this change, which is the same false universal the nominations lede
   *     dropped one commit earlier and `moments.bothNoteSomeNoCall` dropped
   *     the commit after. Corrected IN PLACE rather than behind a variant,
   *     because the ternary above prints it only on a set that holds a
   *     nomination — there is no bill-only render of it to protect.
   *
   * The condition is written as a RULE, not as an observation about this
   * grid, so it does not read as a hint that some card here is callable on a
   * set where none is. Pinned in tests/moments-ui.unit.spec.ts.
   */
  const kinds = new Set(moment.vehicles.map(vehicleKind));
  const vehiclesKey =
    kinds.has('bill') && kinds.has('nomination')
      ? { heading: 'vehiclesHeadingMixed', lede: 'vehiclesLedeMixed' }
      : kinds.has('nomination')
        ? { heading: 'vehiclesHeadingNominations', lede: 'vehiclesLedeNominations' }
        : {
            heading: 'vehiclesHeading',
            lede:
              bothNoteKey(moment.vehicles) === 'moments.bothNoteSomeNoCall'
                ? 'vehiclesLedeSomeSettled'
                : 'vehiclesLede',
          };

  // Citation + Congress.gov actions page per vehicle, resolved here so the
  // timeline stays a pure renderer and never reaches into the bill corpus.
  //
  // NOMINATION SLUGS ARE SKIPPED — getBill() misses, and that is the correct
  // outcome rather than a gap to fill: the live layer that feeds this timeline
  // is bill-only end to end (scripts/moment-updates-map.mjs's momentVehicles()
  // filters to kind==='bill', and lib/moment-updates-gate.mjs requires every
  // stored vehicle to resolve in data/bills.json), so no nomination can ever
  // have a row here to caption. A nomination-only Moment renders the empty
  // ledger this section already renders when no revision exists, which is
  // honest rather than empty-shaped.
  const timelineVehicles: Record<string, TimelineVehicle | undefined> = {};
  for (const v of moment.vehicles) {
    const raw = getBill(v.slug);
    if (!raw) continue;
    timelineVehicles[v.slug] = {
      citation: formatCitation(raw.bill_type, raw.bill_number),
      // Congress.gov's own full list of actions for the bill — the place the
      // honest overflow line ("N further recorded actions this day") sends a
      // reader who wants everything the cap held back.
      actionsUrl: raw.congress_gov_url ? `${raw.congress_gov_url}/all-actions` : null,
    };
  }

  /*
   * STILL OPEN, OR KEPT AS THE RECORD — AND WHERE THE CALL GOES (wireframes
   * v2, 2026-09-29, question-single.html and question-multi.html). `open` is
   * each card's own "Read + call" decision (lib/moments-ui.ts
   * questionVehicles: billCtaKey / nominationCtaKey over the inputs the grid
   * always passed), so the list a vehicle sits in and the label on its button
   * are one decision read two ways.
   *
   *   one open bill  → the bill page's own call panel sits on this page (Q6
   *                    b), with exactly the props /bills/[id] computes
   *                    (lib/bill-call-panel.ts). The card's "Read + call"
   *                    lands on it (#act).
   *   several open   → a "Still open" list with a stable id (#still-open).
   *                    Each card lands on its own bill's panel.
   *   nothing open   → no call on this page.
   *
   * Settled vehicles sit below the open ones as record-only rows, each with
   * one status word from the closed set (lib/status-word.ts) and the record's
   * outcome sentence (page 1, rule 6: a settled decision shows no call
   * apparatus).
   */
  const openVehicles = vehicles.filter((v) => v.open);
  const recordVehicles = vehicles.filter((v) => !v.open);
  const callableKinds = openVehicles.map((v) => v.kind);
  const panel = questionHasPanel(callableKinds)
    ? billCallPanelProps(openVehicles[0].vehicle.slug, locale, { t, fmtDate })
    : null;

  // Group headings print when they tell the reader something: both whenever
  // both groups are on the page, and "Still open" whenever there is no panel
  // on the page, so the list is where the call goes. A one-bill question with
  // nothing settled prints neither.
  const stillOpenHeading = openVehicles.length > 0 && (recordVehicles.length > 0 || !panel);
  // The AI label covers the cards' decoded headlines and yes-or-no lines. A
  // record row prints neither (its words are the record's), so a section of
  // rows alone carries no label: a label over text a model did not write is
  // over-labeling, which erodes the label (constitution-08).
  const anyCard = openVehicles.length > 0 || recordVehicles.some((v) => v.kind === 'nomination');

  /** One vehicle's card, exactly as the grid rendered it — plus its chamber
   *  tag and the screen-reader words on its button — landing on this page's
   *  panel when the panel is here, and on the vehicle's own panel otherwise. */
  const vehicleCard = ({ vehicle: v, line, group, ctaKey, kind }: QuestionVehicle) => {
    /* ONE LIST, TWO CARDS. The branch is on the vehicle's KIND, read through
       the one normalizer (lib/moments.ts vehicleKind — absent means 'bill',
       stated in exactly one place), never on the shape of the slug.
       MomentNominationCard is MomentVehicleCard's sibling and not its
       generalization; the reasoning is in its own header. Both render at
       identical weight with the identical call button, so a mixed list never
       reads as recommending one vehicle over the other. */
    if (kind === 'nomination') {
      const nomination = getNomination(v.slug);
      if (!nomination) return null;
      return (
        <MomentNominationCard
          key={v.slug}
          slug={v.slug}
          citation={nomination.citation}
          description={nomination.nominee_description}
          organization={nomination.organization}
          status={nomination.status}
          lastActionDate={nomination.last_action_date}
          receivedDate={nomination.received_date}
          execCalendarNumber={nomination.exec_calendar_number}
          role={localeText(v.role, locale)}
          /* "Read + call" is a promise about the page this button opens, so
             it is asked of the RECORD (nominationCtaKey): a nomination the
             Senate has finished with, or one its record never described,
             opens a page whose entire rail is "No call to make". */
          ctaLabel={t(ctaKey)}
          /* "Read + call" lands ON the call panel, anything else at the
             page's top — one decision, read off the same key as the label
             (SY-10; vehicleCtaHref). */
          ctaHref={vehicleCtaHref(`/nominations/${v.slug}`, ctaKey)}
          statusLine={line}
          noDecodeNote={t('nominations.noDecodeNote')}
        />
      );
    }
    const raw = getBill(v.slug);
    if (!raw) return null;
    const bill = localizeBill(raw, locale);
    const identifier = formatCitation(bill.bill_type, bill.bill_number);
    // The same rule the bill page applies to its coverage box, switch
    // included: while the box is off site-wide (owner, 2026-11-25, "Remove it
    // everywhere for now"; lib/coverage-switch.ts) this is 0 and the card
    // prints no outlet count. With it on (owner, 2026-11-13): a card never
    // counts outlets for a one-sided set the bill's own page does not show. On a live or stale question every vehicle is a
    // Big Question bill, so this changes nothing there; it matters on a
    // settled question, whose bills are no longer part of one. It counts the
    // same list the bill page shows, twins' articles included (owner,
    // 2026-11-13), so the card and the page never disagree.
    const coverageCount = new Set(
      coverageShownOnBillPage(getCoverageWithTwins(v.slug).articles, getMomentsForBill(v.slug).length > 0).map((a) =>
        normalizeSource(a.source)
      )
    ).size;
    // An adopted concurrent resolution's card says what that means, as its
    // bill page does (lib/concurrent-explainer.ts).
    const concurrentReading = adoptedConcurrentReading(raw);
    return (
      <MomentVehicleCard
        key={v.slug}
        slug={v.slug}
        identifier={identifier}
        headline={bill.ai_headline}
        title={bill.short_title ?? bill.title}
        status={bill.status}
        statusKey={statusKeyFor(bill)}
        tags={bill.issue_tags ?? []}
        lastActionDate={bill.last_action_date}
        floorSuspended={calendarMarkSuspended(raw)}
        coverageCount={coverageCount}
        role={localeText(v.role, locale)}
        ctaLabel={t(ctaKey)}
        /* "Read + call" opens the call panel (#act) instead of the bill's top
           (SY-10) — and when that panel is on THIS page, it opens this one.
           "Read the bill" opens the bill page's top. Same key as the label. */
        ctaHref={panel ? CALL_PANEL_ANCHOR : vehicleCtaHref(`/bills/${v.slug}`, ctaKey)}
        ctaContext={ctaKey === 'moments.readCall' ? t('moments.readCallAbout', { citation: identifier }) : undefined}
        /* The chamber it started in, where the list used to group by chamber
           (owner, 2026-09-24: "House and Senate movement should always be
           recorded under a single Big Question even if they may have
           different names"). */
        tag={t(`moments.status.group.${group}`)}
        statusLine={line}
        calendarLabel={t('bills.onCalendar')}
        explainer={concurrentReading ? <ConcurrentExplainer reading={concurrentReading} /> : undefined}
      />
    );
  };

  /** One settled vehicle: its citation, one status word, the record's
   *  outcome sentence (the settled box's, `bill.settled.*`) and a way to read
   *  it. A nomination keeps its record card. */
  const recordRow = (qv: QuestionVehicle) => {
    if (qv.kind === 'nomination') {
      const card = vehicleCard(qv);
      return card ? <li key={qv.vehicle.slug}>{card}</li> : null;
    }
    const raw = getBill(qv.vehicle.slug);
    if (!raw) return null;
    const bill = localizeBill(raw, locale);
    const settled = settledDecision(raw);
    const date = settledDecisionDate(raw);
    const word = statusWord(raw);
    const concurrentReading = adoptedConcurrentReading(raw);
    return (
      <MomentRecordRow
        key={qv.vehicle.slug}
        slug={qv.vehicle.slug}
        identifier={formatCitation(bill.bill_type, bill.bill_number)}
        word={word}
        wordLabel={t(`bills.statusWord.${word}`)}
        /* The settled box's sentence where the bill page reads the decision as
           over; otherwise (a settled QUESTION's vehicle the record still
           holds open) the vehicle's own status line from the record. */
        outcome={
          settled ? (
            <p>{settledOutcomeSentence(t, settled, date ? fmtDate(date) : null)}</p>
          ) : (
            <MomentStatusLine line={qv.line} />
          )
        }
        explainer={concurrentReading ? <ConcurrentExplainer reading={concurrentReading} /> : undefined}
        readLabel={t('moments.readBill')}
      />
    );
  };

  /* The desk's short list of the same open vehicles (several-bills questions
     only; the one-bill question's rail is its panel). */
  const railItems = panel
    ? []
    : openVehicles.flatMap(({ vehicle: v, line, ctaKey, kind }) => {
        const identifier =
          kind === 'nomination'
            ? getNomination(v.slug)?.citation
            : (() => {
                const raw = getBill(v.slug);
                return raw ? formatCitation(raw.bill_type, raw.bill_number) : undefined;
              })();
        if (!identifier) return [];
        return [
          {
            key: v.slug,
            identifier,
            statusLine: line,
            href: vehicleCtaHref(kind === 'nomination' ? `/nominations/${v.slug}` : `/bills/${v.slug}`, ctaKey),
            ctaLabel: t(ctaKey),
            ctaContext: t('moments.readCallAbout', { citation: identifier }),
          },
        ];
      });

  /*
   * THE DESK WITHOUT A PANEL, FROM 80rem (layout pass round 2, 2026-11-28).
   * With the panel the desk keeps its two stacks (see DESK). Without one — a
   * question with several open bills, or with none — the long list of bill
   * cards left column 2 ending far above column 1, so here every block is its
   * own grid item (the LEAD, SIDE and REST wrappers become `display:
   * contents`) and the desk runs in rows, each read left then right:
   *
   *   rows 1–2  what Congress is deciding | the desk's "Still open" list,
   *                                         then reader questions
   *   row 3     the bills, across both columns, their cards two across
   *   rows 4–6  where it stands, then     | what's moved, then how Big
   *             why this question exists  | Questions get made and the
   *                                         lifecycle note
   *
   * ROWS 4–6 ARE TWO COLUMNS THAT EACH RUN ON (layout pass round 3,
   * 2026-11-28). Round 2 gave "why" a row of its own under where | moved, so
   * the long timeline left a hole under "where" and "why" left one beside
   * itself. Now "where" sits in row 4, "why" spans rows 5–6 under it, "what's
   * moved" spans rows 4–5 and the closing notes take row 6. The grid gives a
   * spanning block's extra height to the row that no single-row block has
   * set: row 4 stays the height of "where", so "why" starts right under it,
   * and row 5 takes what the timeline or "why" needs beyond that. Each column
   * then reads straight down. The source order (where, moved, why, closing)
   * is the phone's, untouched; left then right, row by row, it is also the
   * order the desk shows.
   *
   * A LONG LIST (four or more bills still open, Iran war powers today) is
   * the one exception in rows 1–2: the list is capped at the window's
   * height, and with reader questions under it column 2 would run far past
   * "deciding". So reader questions stay in column 1 under "deciding" (row
   * 2), and the list stands beside both. Four is where the two arrangements
   * cross: each item is about 150px, so four or more fill more height than
   * "deciding" does. At 80rem the list is not sticky (the layout SPEC: at
   * xl nothing on this page is sticky). Round 2 made it sticky with an
   * h2-size heading, and a focused "Read + call" then ended a third of a
   * pixel outside the window at 1280×720 in WebKit (rule 7,
   * tests/question-pages.spec.ts). The likely reason, worked out on paper
   * and not measured: the 34px × 1.15 heading moved every link down a
   * fractional 6.6px, and the focus scroll lands on a whole pixel. The
   * links' scroll margin (below) is there to cover any fraction a later
   * change brings back, and the heading, h2-size again from round 4 to
   * match "deciding", has a whole-pixel line box (RAIL_HEADING below).
   *
   * With no "where it stands", row 4 is what's moved | why, and the closing
   * notes run below. With nothing to sit beside "deciding" (no list and no
   * reader questions), the bills take column 2 of row 1 instead.
   *
   * In the bills' row, ONE record row (kept as the record) and the note
   * under the cards ("No side is pre-selected…") stand side by side, so
   * neither leaves half the row empty; two or more record rows run two
   * across with the note under them.
   *
   * Source order is unchanged: the desk-only list sits right after
   * "deciding" in the source (it is display: none below 62rem, so a phone
   * never meets it), and every other block keeps its place, so the phone,
   * the keyboard and a
   * screen reader meet the blocks top to bottom, left to right. From 62rem
   * to 1279 every block is in column 1 and the list rides sticky in column
   * 2, as before: it spans the seven rows the column can hold (deciding,
   * reader questions, bills, where, moved, why, closing).
   */
  const wide = !panel;
  const hasRail = wide && railItems.length > 0;
  /* The list's heading beside "deciding" (round 4): the same size, tracking
   * and look as that heading from 62rem, where the two share a top rule.
   * text-h2 is 34px from 62rem (3.5vw is past the clamp's ceiling at 992px
   * and up), so the heading's line box is pinned at a whole 39px (34 × 1.15
   * is 39.1): the links below it move by whole pixels only, and the rail's
   * height cap (the window less 2rem) is untouched. The hairline over the
   * first item goes, as "deciding" has none under its heading; the rest keep
   * theirs. The component (components/MomentStillOpenRail.tsx) is unchanged. */
  const RAIL_HEADING =
    'min-[62rem]:[&_#still-open-rail]:text-h2 min-[62rem]:[&_#still-open-rail]:leading-[39px] ' +
    'min-[62rem]:[&_#still-open-rail+ul>li:first-child]:border-t-0';
  const longRail = hasRail && railItems.length >= 4;
  const besideDeciding = wide && (hasRail || readerQuestionsFor(id) !== null);
  const hasWhere = Boolean(summaryRevision && !VERBATIM_MODE);
  const COL1 = 'min-w-0 min-[62rem]:max-xl:col-start-1';
  const place = {
    deciding: wide ? ` ${COL1} xl:col-start-1 xl:row-start-1` : '',
    // The wrapper of the list and reader questions: column 2 of row 1, or,
    // for a long list, no box at all, so each is placed on its own.
    beside: longRail ? 'contents' : 'min-w-0 min-[62rem]:max-xl:contents xl:col-start-2 xl:row-start-1',
    rail: longRail ? ' xl:col-start-2 xl:row-start-1 xl:row-span-2 xl:self-start' : '',
    // Beside "deciding" (no list above it) it takes that section's 3px rule,
    // so the row's two tops match.
    reader: longRail
      ? ` ${COL1} xl:col-start-1 xl:row-start-2`
      : ` ${COL1}${hasRail ? '' : ' xl:mt-0 xl:border-t-[3px] xl:border-ink'}`,
    bills: !wide
      ? ''
      : besideDeciding
        ? ` ${COL1} xl:col-span-2 xl:col-start-1 xl:row-start-3`
        : // Beside "deciding" it takes that section's 3px rule, as above.
          ` ${COL1} xl:col-start-2 xl:row-start-1 xl:mt-0 xl:border-t-[3px] xl:border-ink`,
    where: wide ? ` ${COL1} xl:col-start-1 xl:row-start-4` : '',
    moved: wide
      ? ` ${COL1} ${hasWhere ? 'xl:col-start-2 xl:row-start-4 xl:row-span-2' : 'xl:col-start-1 xl:row-start-4'}`
      : '',
    why: wide
      ? ` ${COL1} ${hasWhere ? 'xl:col-start-1 xl:row-start-5 xl:row-span-2' : 'xl:col-start-2 xl:row-start-4'}`
      : '',
    // Under "what's moved" it opens with a hairline, as each block above it
    // does.
    closing: wide
      ? ` ${COL1} ${hasWhere ? 'xl:col-start-2 xl:row-start-6 xl:border-t xl:border-line xl:pt-4' : 'xl:col-span-2 xl:col-start-1 xl:row-start-5'}`
      : '',
  };
  // The bills' full-width row: the cards run two across, each row's two the
  // same height, their call buttons level at the foot (round 4).
  const billsRow = besideDeciding;
  // On that row, one settled record row stands beside the note under the
  // cards; two or more run two across (see the note above `wide`).
  const recordBesideNote = billsRow && recordVehicles.length === 1;
  const recordsAcross = billsRow && recordVehicles.length > 1;

  return (
    <article className={`${WRAP} pt-6 pb-12 md:pt-8`}>
      {/* 1 · Moment header — above the desk. It names the question and dates
             the record; both columns below answer to it. From 80rem it is a
             row (layout pass round 3, 2026-11-28): the crumb, the h1 and the
             topic on the left, the record's status for the question on the
             right in 20rem, their bottoms aligned. The left cell is 848 at
             1216, wider than the h1's own 24ch bound, so a title wraps where
             it did before the layout pass (round 2 held it to the desk's 608,
             and "Government funding deadline" broke onto two lines). Below
             80rem it stacks in source order, as before the layout pass. */}
      <div className="xl:grid xl:grid-cols-[minmax(0,1fr)_minmax(0,20rem)] xl:items-end xl:gap-x-12">
        <div className="min-w-0">
          <p className="flex flex-wrap items-center gap-3 text-sm">
            <Link
              href="/questions"
              className="inline-flex min-h-11 items-center font-semibold text-ink-2 underline transition-colors hover:text-ink"
            >
              {t('moments.crumb')}
            </Link>
            <span className="text-2xs leading-tight font-extrabold tracking-[0.1em] text-ink-2 uppercase">
              {isSettled ? t('moments.settledBadge') : t('moments.liveBadge')}
            </span>
          </p>

          {/* The h1 carries the same measure bound the bill page's h1 carries —
              an unbounded display line across the page shell is not a heading, it
              is a banner. Same utility, same value. */}
          <h1 className="mt-3 max-w-[24ch] text-h1-bill font-extrabold text-ink">{name}</h1>
          {/* The topic under the title, never ahead of it (owner, 2026-11-28:
              the title "should be bigger and more pronounced", the topic "next
              to the title or under it and in a smaller font"). */}
          <p className="mt-3">
            <Chip tone="tag">{t(`categories.${moment.category}`)}</Chip>
          </p>
          {!glance && (
            <p className="mt-5 max-w-read text-xs text-ink-2">
              {dataAsOf}
              <StalenessNote checkedAt={freshness.checkedAt} />
            </p>
          )}
        </div>

        {/* The record's own status for the whole question. The staleBanner that
            stood here ("scheduled review passed…") is gone: a lapsed review date
            is the owner's curation reminder, sent by the nightly watcher, and
            the currency a reader needs is this line — re-derived from the
            record on every build — plus the "Summary updated" date printed
            under the summary it describes. */}
        {lead && glance?.line !== lead && (
          <section aria-labelledby="record-status" className="mt-6 max-w-read min-w-0 xl:mt-0">
            <h2
              id="record-status"
              className="text-2xs leading-tight font-extrabold tracking-[0.1em] text-ink-2 uppercase"
            >
              {t('moments.status.label')}
            </h2>
            {leadSubject ? (
              <>
                <p className="mt-2 flex flex-wrap items-baseline gap-x-2" data-question-line-bill>
                  <Link
                    href={leadSubject.href}
                    className="-my-3 inline-block py-3 text-md font-semibold text-go underline transition-colors hover:text-go-deep"
                  >
                    {leadSubject.label}
                  </Link>
                  <MomentStatusDate date={lead.date} inline />
                </p>
                <MomentStatusLine line={lead} size="md" dateless />
              </>
            ) : (
              <MomentStatusLine line={lead} size="md" className="mt-2" />
            )}
            {explainer && <p className="mt-2 text-sm text-ink-2">{t('moments.status.explainer')}</p>}
          </section>
        )}
      </div>
      {glance && (
        <QuestionGlance
          glance={glance}
          panelSlug={panel?.slug ?? null}
          dataAsOf={dataAsOf}
          checkedAt={freshness.checkedAt}
        />
      )}

      {/* THE DESK — three blocks in reading order (see DESK): the LEAD
          (what Congress is deciding, then the bills), the RAIL (the call),
          then the REST (where it stands, what's moved, why this question
          exists, the closing notes); the RAIL and the REST share the SIDE
          wrapper. Below 62rem they stack in exactly that order, so on a phone
          the call panel follows the question's answer and its bill directly;
          from 62rem to 1279 the rail rides beside the whole column; from 80rem
          the panel and the rest fill column 2 beside the lead, and a desk
          with no panel runs in rows (see `place`). */}
      <div className={`mt-8 ${DESK}`}>
        {/* THE LEAD (2 · 3). Each section keeps its own mt-8 rhythm. Without
            a panel it is `display: contents` and its blocks are placed one by
            one (see `place` above). */}
        <div className={wide ? 'contents' : 'min-w-0 min-[62rem]:col-start-1 min-[62rem]:row-start-1'}>
          {/* 2 · The Moment entry's own summary — the page's one reading passage,
              and so the one place Besley is spent. Provenance, spelled out because
              this page renders two passages with DIFFERENT provenance and the
              comment here has twice named it wrong: this one comes from
              data/moments.json, whose name, summary and role sentences are
              AI-written (scripts/moment-draft.mjs) and reach the page through a
              merge into that file, after check-moments.mjs's gates pass — which
              is all moments.howMadeBody promises: automated gates before it
              publishes. The "Where it stands" revision further down is written
              nightly by the collector (scripts/moment-updates.mjs), gate-checked
              and published with no merge at all. Never let the two blur — the
              difference is the path to the page, not the authorship. */}
          <section aria-labelledby="deciding" className={`border-t-[3px] border-ink pt-4${place.deciding}`}>
            <h2 id="deciding" className="text-h2 font-extrabold text-ink">
              {isSettled || explainer ? t('moments.decidingSettled') : t('moments.decidingLive')}
            </h2>
            {isSettled && <p className="mt-4 max-w-read font-semibold text-ink">{t('moments.settledBanner')}</p>}
            {/* AI labeled at FIRST contact — directly above the passage it
                labels. This chip stood in the header over the dek; the dek was
                the summary's own first sentence rendered twice within one mobile
                screen (2026-08 review), so the duplicate render dropped and the
                label moved down with the passage. */}
            <p className="mt-4">
              <Chip tone="ai" marker={t('common.aiMarker')}>
                {t('bill.aiChip')}
              </Chip>
            </p>
            <p className="mt-4 max-w-read font-reading text-lg text-ink">{summary}</p>
            <p className="mt-5 max-w-note text-xs font-semibold text-ink-2">{t('bill.aiDisclaimer')}</p>
            {/* When this summary last changed — the honest replacement for
                hiding a question past its review date. `reviewed` when a
                change set it, else the day it opened. */}
            <p className="mt-2 max-w-note text-xs text-ink-2">
              {t('moments.status.lastReviewed', { date: fmtDate(lastReviewedDay(moment)) })}
            </p>
          </section>

          {/* Without a panel, from 80rem, column 2 beside "deciding": the
              desk's "Still open to a call" list, then reader questions (rows
              1–2 of `place` above; a long list stands beside both). From
              62rem to 1279 the wrapper is `display: contents`: the list
              rides sticky in column 2 beside the whole column, as the panel
              does, and reader questions stay in column 1. Desk only
              (display: none below 62rem, where the column's own list is the
              list), capped at the window's height with the list scrolling
              inside it (components/MomentStillOpenRail.tsx). Each link keeps
              12px of scroll margin, so a focus scroll that lands on a whole
              pixel still leaves the whole link and its focus ring on screen
              (rule 7), whatever fraction of a pixel the blocks above leave. */}
          {besideDeciding ? (
            <div className={place.beside}>
              {hasRail && (
                <div
                  className={`hidden min-w-0 min-[62rem]:flex min-[62rem]:max-h-[calc(100dvh-2rem)] min-[62rem]:max-xl:sticky min-[62rem]:max-xl:top-4 min-[62rem]:max-xl:col-start-2 min-[62rem]:max-xl:row-start-1 min-[62rem]:max-xl:row-span-7 min-[62rem]:max-xl:self-start min-[62rem]:[&_a]:scroll-my-3 ${RAIL_HEADING} ${place.rail.trim()}`}
                >
                  <MomentStillOpenRail heading={t('moments.stillOpenRailHeading')} items={railItems} />
                </div>
              )}
              {/* Reader questions: bank questions answered once from quoted official sources (renders only where data/reader-questions.json has an entry). */}
              <ReaderQuestions id={id} locale={locale} className={place.reader.trim()} />
            </div>
          ) : (
            <ReaderQuestions id={id} locale={locale} />
          )}

          {/* 3 · The bills — STILL OPEN, THEN KEPT AS THE RECORD (wireframes
              v2, 2026-09-29). Open vehicles are cards whose "Read + call"
              lands on a call panel; settled ones are rows that show the record
              and a way to read it, with nothing that dials. The grouping by
              chamber this replaced survives as each card's "Started in the
              House / Senate" tag. */}
          <section className={`mt-8 border-t border-line pt-4${place.bills}`} aria-labelledby="vehicles-h">
            {/* On the full-width row (from 80rem, no panel) the heading and
                its lede sit left and the cards' AI note right, both still
                above the cards they describe. Elsewhere they stack. */}
            <div className={billsRow ? 'xl:grid xl:grid-cols-2 xl:items-end xl:gap-x-16' : undefined}>
              <div className="min-w-0">
                <h2 id="vehicles-h" className="text-h2 font-extrabold text-ink">
                  {t(`moments.${vehiclesKey.heading}`)}
                </h2>
                <p className="mt-2 max-w-note text-sm text-ink-2">{t(`moments.${vehiclesKey.lede}`)}</p>
              </div>
              {/* Every card leads with an AI-decoded headline and carries the
                  vehicle's `role` — what a yes and a no vote do — which is
                  model-written too (scripts/moment-draft.mjs, CLAUDE.md's
                  2026-08-07 amendment), and the card's button drives a call. So
                  the note names both pieces (pre-launch audit 2026-07-25,
                  constitution-05; widened 2026-08-09), and it is not gated on a
                  decode: the gate requires a `role` on every vehicle. The "where
                  there is one" clause keeps the headline half honest on a card
                  that fell back to its official title. It is gated on a CARD
                  being here at all: a settled vehicle's record row prints no AI
                  text (see `anyCard`). */}
              {anyCard && (
                <p className={billsRow ? 'mt-5 min-w-0 xl:mt-0' : 'mt-5'}>
                  <Chip tone="ai" marker={t('common.aiMarker')} className="max-w-note">
                    {t('moments.vehiclesAiNote')}
                  </Chip>
                </p>
              )}
            </div>

            {/* STILL OPEN. One card per row in the reading column; two across
                on the bills' full-width row (from 80rem, no panel), the two
                cards of a row the same height (round 4: the card is a flex
                column whose call button sits at its foot, so the buttons line
                up and the shorter card's extra room falls above its button).
                Authoring order, as data/moments.json lists them, read left
                then right. */}
            {openVehicles.length > 0 && (
              <div className="mt-6" data-still-open>
                {stillOpenHeading && (
                  <h3 id={STILL_OPEN_ID} className="border-b border-line pb-2 text-sm font-bold text-ink">
                    {t('moments.stillOpenHeading', { count: openVehicles.length })}
                  </h3>
                )}
                <div className={`mt-4 grid gap-4${billsRow ? ' xl:grid-cols-2' : ''}`}>
                  {openVehicles.map(vehicleCard)}
                </div>
              </div>
            )}

            {/* SETTLED · KEPT AS THE RECORD. Rows, not cards: the record's
                word, its outcome sentence and "Read the bill" (rule 6). On
                the bills' full-width row, one row stands beside the note
                below it and two or more run two across (see `place`). */}
            <div className={recordBesideNote ? 'xl:grid xl:grid-cols-2 xl:items-start xl:gap-x-16' : undefined}>
              {recordVehicles.length > 0 && (
                <div className="mt-8 min-w-0" data-record-list>
                  <h3 className="border-b border-line pb-2 text-sm font-bold text-ink">
                    {t('moments.settledGroupHeading', { count: recordVehicles.length })}
                  </h3>
                  <ul
                    className={`list-none${recordsAcross ? ' xl:grid xl:grid-cols-2 xl:gap-x-16 xl:[&>li]:min-w-0' : ''}`}
                  >
                    {recordVehicles.map(recordRow)}
                  </ul>
                </div>
              )}

              {/* "Every link above opens the same call flow" was printed here
                  unconditionally — true of a bill card whose decision is still
                  open, and false of a settled bill (record-only panel since
                  2026-09-28) and of a nomination card whose page has no call
                  script waiting on it. Asked of the SET, because that is what
                  the sentence quantifies over (lib/moments-ui.ts bothNoteKey). A
                  set whose every vehicle can be called keeps
                  `moments.bothNote` byte for byte. */}
              <p className={`mt-6 max-w-note text-sm text-ink-2${recordBesideNote ? ' min-w-0 xl:mt-8' : ''}`}>
                {t(bothNoteKey(moment.vehicles))}
              </p>
            </div>
          </section>
        </div>

        {/* SIDE — the rail and the rest, in one wrapper (layout pass
            2026-11-28; see the note above DESK). From 62rem to 1279 the
            wrapper is `display: contents`, so the rail and the rest are placed
            on the desk exactly as before. From 80rem it is column 2: the rail
            on top, then where it stands, what's moved and why, so both
            columns carry content the whole way down. Below 62rem it is an
            ordinary block, and the order is the phone's reading order. Without
            a panel it is `display: contents` (see `place` above). */}
        <div className={wide ? 'contents' : 'min-w-0 min-[62rem]:max-xl:contents xl:col-start-2 xl:row-start-1'}>
          {/* THE RAIL — the call, on a question with ONE OPEN BILL: the bill
              page's own call panel (Q6 b; Q5 a, one call route, inline), in
              the bill page's own rail wrapper — sticky from 62rem to 1279 and
              at the top of column 2 from 80rem, capped at the window's height
              with the panel scrolling inside it on the desk — and, on a
              phone, in flow right after the bills with the column's own 2rem
              rhythm. No floating "Make the call" button here: the wireframe
              draws none on a question page (see the PR). With SEVERAL OPEN,
              the desk's short "Still open to a call" list stands beside
              "deciding" instead (above, after that section in the source). */}
          {panel && (
            <div className={`mt-8 ${RAIL} min-[62rem]:mt-0 min-[62rem]:flex min-[62rem]:max-h-[calc(100dvh-2rem)]`}>
              <ActionPanel {...panel} />
            </div>
          )}

          {/* THE REST: where it stands, what's moved, why this question exists,
              then how Big Questions get made and the lifecycle note. (The
              section numbers in the comments below are the old page's.) */}
          <div className={wide ? 'contents' : 'min-w-0 min-[62rem]:col-start-1 min-[62rem]:row-start-2'}>
            {/* 3 · "Where it stands" — the machine-written state summary (v2 spec
                §7). It comes AFTER the summary section above on purpose: the
                issue stays front-and-center and dated motion is subordinate to it
                (from 80rem it sits in column 2 under the panel, or below the
                bills without one — always after the summary in reading order).
                Renders NOTHING when no revision exists — an empty placeholder
                promising a summary later is a claim about our pipeline, not about
                Congress, and this surface only makes the second kind of claim.

                THE EDITORIAL LAW (owner-settled 2026-07-25, v2 §2): "Truth about
                the record, attribution about the spin… When the record is silent —
                motive, likelihood, what it really means — Oravan's voice stops, and
                named sources speak or nobody does. Speculation never wears our
                voice." The gate lints this text in BOTH languages before it can
                land; what the page owes the law is the labeling and the receipts —
                the AI chip above the passage, the standing disclaimer under it, and
                the dated record of every time the summary was rewritten. */}
            {/* VERBATIM_MODE hides this entire block: unlike a timeline item, a
                summary has no government record to fall back to, so the honest
                off-state is silence (the section is already absent when no revision
                exists — see lib/moment-updates.ts). */}
            {summaryRevision && !VERBATIM_MODE && (
              <section aria-labelledby="where-it-stands" className={`mt-8 border-t border-line pt-4${place.where}`}>
                <h2 id="where-it-stands" className="text-h2 font-extrabold text-ink">
                  {t('moments.updates.whereHeading', { date: fmtDate(summaryRevision.as_of_day) })}
                </h2>
                {/* AI labeled at FIRST contact — above the passage, never in a
                    footnote. Reuses the page's own chip pattern, and appears only
                    when a model wrote the passage below it (see `currentIsAi`). */}
                {currentIsAi && (
                  <p className="mt-4">
                    <Chip tone="ai" marker={t('common.aiMarker')} className="max-w-read">
                      {t('moments.updates.summaryAiChip')}
                    </Chip>
                  </p>
                )}
                {/* Franklin, not Besley: the reading voice is spent on the ONE
                    passage above (a bill's decoded prose and the words a caller
                    says aloud). This is Oravan stating where the record currently
                    stands — its own voice, in its own font, and visibly
                    subordinate to the section it follows. */}
                <p className="mt-4 max-w-read text-md text-ink">
                  {localeText(summaryRevision.text, locale)}
                </p>
                {/* The standing caveat describes AI text ("AI-drafted summary…"),
                    so it travels with the chip: both are claims about how the
                    passage above was written. */}
                {currentIsAi && (
                  <p className="mt-5 max-w-note text-xs font-semibold text-ink-2">{t('bill.aiDisclaimer')}</p>
                )}

                {/* The site's existing native-disclosure idiom (WalkthroughDisclosure):
                    the browser's own marker is kept and merely toned, so the
                    affordance survives with no client JavaScript and no icon. */}
                {priorRevisions.length > 0 && (
                  <details className="mt-5 max-w-read rounded-control border border-line-strong bg-paper px-4 pb-2">
                    <summary className="min-h-11 cursor-pointer py-3 text-sm font-bold text-ink select-none marker:text-ink-2 hover:text-go-deep">
                      {t('moments.updates.revisionsToggle', { count: priorRevisions.length })}
                    </summary>
                    {/* The label follows the AI text. When the current summary is
                        hand-authored the chip above is gone, and any model-written
                        version in the history would otherwise render with no label
                        at all — so it moves here, once, over the list it describes.
                        Still one AI chip per section (v2 spec §7), never two. */}
                    {!currentIsAi && historyIsAi && (
                      <p className="mt-1 mb-2">
                        <Chip tone="ai" marker={t('common.aiMarker')} className="max-w-read">
                          {t('moments.updates.summaryAiChip')}
                        </Chip>
                      </p>
                    )}
                    <ol className="mt-2 list-none">
                      {priorRevisions.map((rev) => {
                        /* changed_because holds the collector's machine tokens
                           ('seed', 'updates:+2', 'status:sjres-185-119
                           floor_vote→committee'). This line used to print them, so
                           the page read "Rewritten because seed" — and the Spanish
                           page read the same English token (audit constitution-07).
                           Each token is now a message key; a token this build does
                           not recognize renders nothing at all, and a revision with
                           no recognized token loses the line rather than leaking
                           one. The tokens themselves stay in the data, where they
                           are an audit trail, and stay out of the DOM entirely —
                           the status form carries the raw bill-status enum. */
                        const reasons = revisionReasons(rev.changed_because).map((r) =>
                          t(`moments.updates.reason.${r.key}`, r.values),
                        );
                        return (
                          <li key={rev.id} className="border-t border-line py-3">
                            <p className="text-xs font-bold text-ink-2 tabular-nums">
                              {t('moments.updates.revisionAsOf', { date: fmtDate(rev.as_of_day) })}
                            </p>
                            <p className="mt-1 max-w-read text-sm text-ink">
                              {localeText(rev.text, locale)}
                            </p>
                            {reasons.length > 0 && (
                              <p className="mt-1 max-w-read text-xs text-ink-2">
                                <span className="font-semibold">
                                  {t('moments.updates.revisionReasonLabel')}
                                </span>{' '}
                                {reasons.join(' · ')}
                              </p>
                            )}
                          </li>
                        );
                      })}
                    </ol>
                  </details>
                )}
              </section>
            )}

            {/* 4 · "What's moved" — the dated timeline. The lede carries the client
                sentinel, because a quiet ledger has two possible causes and only
                one of them is Congress's: "nothing moved" is server-rendered from
                the record, "we couldn't check" is the visitor's own clock talking
                (v2 spec §3). */}
            <section aria-labelledby="whats-moved" className={`mt-8 border-t border-line pt-4${place.moved}`}>
              <h2 id="whats-moved" className="text-h2 font-extrabold text-ink">
                {t('moments.updates.timelineHeading')}
              </h2>
              <p className="mt-2 max-w-read text-sm text-ink-2">
                {t('moments.updates.timelineLede', { cap: RENDER_DAY_CAP })}
                <MomentQuietNote checkedAt={freshness.checkedAt} dateLabel={fmtDate(freshness.checkedAt)} />
              </p>
              <MomentTimeline momentId={id} locale={locale} vehicles={timelineVehicles} />
            </section>

            {/* 6 · Why this Moment exists — the column's last section, as the
                   wireframes draw it (v2, 2026-09-29). It sat in the rail under
                   the cards until the rail became the call. */}
            <section className={`mt-8 border-t border-line pt-4${place.why}`} aria-labelledby="why-h">
              <h2 id="why-h" className="text-xs leading-tight font-extrabold tracking-[0.1em] text-ink-2 uppercase">
                {t('moments.whyHeading')}
              </h2>
              <p className="mt-3 max-w-note text-sm text-ink-2">{t('moments.whyCriteria')}</p>

              <p className="mt-5 text-sm font-bold text-ink">{t('moments.signalLabel')}</p>
              <div className="mt-2 flex flex-wrap items-center gap-x-5 gap-y-2">
                {/* the signal is a LABEL — an ink mark. The evidence beside it is a
                    set of links, so it is set as links, in the go tone. */}
                <Chip tone="tag">
                  {QUALIFYING_SIGNAL_TYPES.includes(moment.qualifying_signal.type)
                    ? t(`moments.signalType.${moment.qualifying_signal.type}`)
                    : moment.qualifying_signal.type}
                </Chip>
                {moment.qualifying_signal.refs.map((ref, i) => (
                  <a
                    key={ref}
                    href={ref}
                    target="_blank"
                    rel="noopener noreferrer"
                    className={`${CONTENT_LINK} text-sm`}
                  >
                    {t('moments.evidenceLink', { index: i + 1 })}
                    <ExternalLink className="h-3 w-3" aria-hidden />
                  </a>
                ))}
              </div>

              {/* Hand-curated institutional grounding (v2 spec §5): the CRS / CBO /
                  GAO material a reader can check the summaries against. Auto-
                  discovery of CRS reports was refuted, so these are added by hand
                  when a moment opens and host-allowlisted by the moments gate —
                  which is why the row renders only when a moment actually carries
                  them, and why nothing is invented to fill it. Ink label, green
                  links: the label is a mark, the evidence goes somewhere. */}
              {moment.context_refs && moment.context_refs.length > 0 && (
                <>
                  <p className="mt-5 text-sm font-bold text-ink">{t('moments.updates.refsLabel')}</p>
                  <ul className="mt-2 max-w-note list-none">
                    {moment.context_refs.map((ref) => (
                      <li
                        key={ref.url}
                        className="flex flex-wrap items-baseline gap-x-3 border-t border-line py-2"
                      >
                        <span className="text-2xs leading-tight font-extrabold tracking-[0.1em] text-ink-2 uppercase">
                          {t(`moments.updates.refKind.${ref.kind}`)}
                        </span>
                        <a
                          href={ref.url}
                          target="_blank"
                          rel="noopener noreferrer"
                          className={`${CONTENT_LINK} text-sm`}
                        >
                          {ref.title ? localeText(ref.title, locale) : linkHost(ref.url)}
                          <ExternalLink className="h-3 w-3" aria-hidden />
                        </a>
                      </li>
                    ))}
                  </ul>
                </>
              )}
            </section>

            {/* 7 · How this page is made, and the lifecycle note, in the order
                   they had inside the "why" section. From 80rem they close
                   column 2 under "what's moved", while "why" closes column 1
                   (layout pass round 3, 2026-11-28; see `place`); column 1
                   below that, at the same left edge and measure as when they
                   sat under the desk. */}
            <div className={`mt-8${place.closing}`}>
              <p>
                <Link href="/questions#how" className={`${CONTENT_LINK} text-sm`}>
                  {t('moments.howMadeLink')} →
                </Link>
              </p>

              {!isSettled && (
                <p className="mt-5 max-w-read border-t border-line pt-4 text-sm text-ink-2">
                  {t('moments.lifecycleLive')}
                </p>
              )}
            </div>
          </div>
        </div>
      </div>

      {/* 8 · Browse-all affordance (scarcity) */}
      <p className="mt-8 flex flex-wrap items-baseline gap-x-4 gap-y-1 border-t border-line pt-4">
        <Link href="/questions" className={CONTENT_LINK}>
          {t('moments.browseAll')} →
        </Link>
        <span className="text-xs text-ink-2">{t('moments.scarcityNote', { count: liveCount, cap: LIVE_CAP })}</span>
      </p>
    </article>
  );
}
