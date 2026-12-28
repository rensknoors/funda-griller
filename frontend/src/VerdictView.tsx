import { RefreshCw, Square } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import {
  type BidAdvice,
  type CitedFlag,
  type GuideBidComponent,
  type Listing,
  type RouteRates,
  type ThemeName,
  type Verdict,
  type VerdictError,
  type VerdictInput,
  type VerdictState,
  type VerdictTheme,
  type WalkAwayBasis,
  type WalkAwayDerivation,
  fetchVerdicts,
  isVerdictError,
  runVerdict,
} from "./api";
import { TIER_LABEL } from "./comparison";
import { euro, routeRatesText, signedEuro } from "./format";
import { statusLabel } from "./ListingsTable";
import { PriceScale, type ScaleMarker } from "./charts";
import { TIER_ICON, TierMark } from "./TierMark";
import { coverageNote } from "./Vergelijkbaar";
import { FlagGlyph } from "./FlagGlyph";
import { SignaalChip, SignaalText } from "./Signaal";
import { type Neighbours, WoningHeader } from "./WoningHeader";

type LoadState = { kind: "laden" } | { kind: "fout" } | { kind: "klaar"; data: VerdictState };

const dateTime = new Intl.DateTimeFormat("nl-NL", { dateStyle: "medium", timeStyle: "short" });

const CHANGED_COPY: Record<VerdictInput, string> = {
  case: "het dossier",
  buyer_profile: "je koperprofiel",
  rules: "de regels",
  model: "het model",
  note: "je notitie",
};

const ERROR_COPY: Record<VerdictError["kind"], string> = {
  no_buyer_profile: "Vul eerst je koperprofiel in; zonder profiel is er geen oordeel.",
  invalid_verdict: "Het model gaf een ongeldig antwoord. Het is niet bewaard.",
  llm_unavailable: "Het model is niet bereikbaar. Probeer het later opnieuw.",
  unknown: "Oordeel opvragen mislukt. Probeer het opnieuw.",
};

export function VerdictView(props: {
  listing: Listing;
  neighbours: Neighbours;
  onShowFlag: (flagId: string) => void;
}) {
  const { listing } = props;
  const [state, setState] = useState<LoadState>({ kind: "laden" });
  const [running, setRunning] = useState(false);
  const [runError, setRunError] = useState<VerdictError | null>(null);
  const snapshot = listing.snapshots[0];
  const address = snapshot.address ?? listing.url;
  const heading = useRef<HTMLHeadingElement>(null);

  useEffect(() => {
    document.title = `Oordeel: ${address} · Funda Griller`;
    heading.current?.focus();
  }, [address]);

  useEffect(() => {
    let current = true;
    setState({ kind: "laden" });
    setRunError(null);
    fetchVerdicts(listing.funda_id)
      .then((data) => current && setState({ kind: "klaar", data }))
      .catch(() => current && setState({ kind: "fout" }));
    return () => {
      current = false;
    };
  }, [listing.funda_id]);

  async function handleRun() {
    setRunning(true);
    setRunError(null);
    const result = await runVerdict(listing.funda_id);
    if (isVerdictError(result)) {
      setRunError(result);
    } else {
      try {
        setState({ kind: "klaar", data: await fetchVerdicts(listing.funda_id) });
      } catch {
        setState({ kind: "fout" });
      }
    }
    setRunning(false);
  }

  /** A saved Notitie may make the Oordeel achterhaald: re-read the state in place, no skeleton. */
  async function handleNoteSaved() {
    try {
      const data = await fetchVerdicts(listing.funda_id);
      setState({ kind: "klaar", data });
    } catch {
      // The Oordeel shown stays as it was; the next visit reads it again.
    }
  }

  const data = state.kind === "klaar" ? state.data : null;
  const latest = data?.verdicts[0];

  return (
    <section aria-labelledby="oordeel-title" className="oordeel">
      <WoningHeader
        listing={listing}
        page="oordeel"
        neighbours={props.neighbours}
        headingRef={heading}
        onNoteSaved={handleNoteSaved}
        meta={
          latest ? (
            <span>
              Versie {latest.version} · {dateTime.format(new Date(latest.created_at))}
            </span>
          ) : null
        }
        actions={
          data && latest && !running && !data.out_of_date ? (
            <button type="button" onClick={handleRun}>
              <RefreshCw size={15} aria-hidden="true" />
              Oordeel opnieuw draaien
            </button>
          ) : undefined
        }
      />

      {snapshot.status !== "available" && (
        <div role="status" className="status-banner">
          <span className="chip status-chip">{statusLabel(snapshot.status, snapshot.raw_status)}</span>{" "}
          <strong>
            {snapshot.status === "negotiations"
              ? "Deze woning is onder bod. Controleer bij de makelaar of er nog geboden kan worden."
              : snapshot.status === "sold_under_reservation"
                ? "Deze woning is verkocht onder voorbehoud. Het biedadvies geeft alleen voorwaarden."
                : "Deze woning is verkocht. Een biedadvies is niet meer van toepassing."}
          </strong>
        </div>
      )}
      {state.kind === "laden" && <TierSkeleton status="Oordeel laden" />}
      {state.kind === "fout" && (
        <p role="alert" className="notice error">
          Oordeel laden mislukt. Ga terug naar het dossier en
          open het oordeel opnieuw.
        </p>
      )}
      {data && !latest && !running && (
        <div className="empty-vak">
          <p>
            <strong>Nog geen oordeel.</strong> Een oordeel leest het dossier van deze woning samen met
            je koperprofiel en geeft een van vier uitkomsten, met biedadvies. Een deal-breaker uit je
            profiel geeft direct een harde afwijzing, zonder model.
          </p>
          <button type="button" className="primary" onClick={handleRun}>
            Oordeel opvragen
          </button>
        </div>
      )}
      {running && <Weighing />}
      {runError && (
        <p role="alert" className="notice error">
          {ERROR_COPY[runError.kind]}{" "}
          {runError.kind === "invalid_verdict" && (
            <span className="muted">({runError.problems.join(", ")})</span>
          )}
          {runError.kind === "llm_unavailable" && runError.reason && (
            <span className="muted">({runError.reason})</span>
          )}{" "}
          {runError.kind !== "no_buyer_profile" && (
            <button type="button" className="small" onClick={handleRun} disabled={running}>
              Opnieuw proberen
            </button>
          )}
          {latest && <> Het vorige oordeel blijft hieronder staan.</>}
        </p>
      )}

      {data && latest && !running && (
        <>
          <TierBlock verdict={latest}>
            {data.out_of_date && (
              <div role="status" className="achterhaald-banner">
                <span className="chip stale-chip">Achterhaald</span>
                <p>
                  <strong>Dit oordeel is gebaseerd op een oudere versie</strong> van{" "}
                  {data.changed.map((input) => CHANGED_COPY[input]).join(" en ")}.
                </p>
                <button type="button" onClick={handleRun}>
                  Oordeel opnieuw draaien
                </button>
              </div>
            )}
          </TierBlock>
          <Redenering verdict={latest} fundaId={listing.funda_id} onShowFlag={props.onShowFlag} />
          {latest.bid_advice?.sold_under_reservation && <VoorbehoudBiedadvies advice={latest.bid_advice} />}
          {latest.bid_advice && !latest.bid_advice.sold_under_reservation && (
            <Biedadvies
              advice={latest.bid_advice}
              rulesYear={latest.built_from.rules_year}
              rates={latest.built_from.mortgage_rates ?? null}
              deviationReason={
                latest.bid_advice.guide_bid_deviation_reason && (
                  <SignaalText
                    text={latest.bid_advice.guide_bid_deviation_reason}
                    flags={latest.cited_flags}
                    fundaId={listing.funda_id}
                    onShowFlag={props.onShowFlag}
                  />
                )
              }
            />
          )}
          <VersieStempel verdicts={data.verdicts} />
        </>
      )}
    </section>
  );
}

function TierSkeleton({ status }: { status: string }) {
  return (
    <div className="skeleton tier-skeleton" aria-busy="true">
      <p role="status" className="muted">
        {status}
      </p>
      <div className="skeleton-row" />
      <div className="skeleton-row" />
    </div>
  );
}

/** Rolled through while the model weighs, in the order of the tiers; the first repeats at the end
 * so the roll loops without a jump. */
const WEIGHED_TIERS = ["must_buy", "consider", "skip", "hard_no", "must_buy"] as const;

/** While an Oordeel is being made: the band it will land in, rolling through the tiers as
 * questions, with a reading line and the seconds so far. The roll and clock are decoration; screen
 * readers hear the status, and the note that comes after 45 seconds. */
function Weighing() {
  const [seconds, setSeconds] = useState(0);
  useEffect(() => {
    const start = Date.now();
    const timer = setInterval(() => setSeconds(Math.floor((Date.now() - start) / 1000)), 1000);
    return () => clearInterval(timer);
  }, []);
  return (
    <div className="weighing" aria-busy="true">
      <div className="weighing-roll" aria-hidden="true">
        <div className="weighing-stack">
          {WEIGHED_TIERS.map((tier, index) => {
            const Icon = TIER_ICON[tier];
            return (
              <div key={index} className={`weighing-row weighing-${tier}`}>
                <span className="weighing-glyph">
                  <Icon size={26} strokeWidth={2.4} />
                </span>
                <span className="weighing-label">
                  {TIER_LABEL[tier]}
                  <span className="weighing-q">?</span>
                </span>
              </div>
            );
          })}
        </div>
      </div>
      <div role="status" className="weighing-words">
        <p className="weighing-status">
          Model weegt het dossier tegen je koperprofiel…
          <span className="weighing-clock num" aria-hidden="true">
            {seconds} s
          </span>
        </p>
        {seconds >= 45 && (
          <p className="weighing-note">Nog bezig. Het model krijgt tot vijf minuten.</p>
        )}
      </div>
      <span className="weighing-line" aria-hidden="true" />
    </div>
  );
}

/** The tier owns a full band; an Achterhaald Oordeel keeps its colour and says so inside the band. */
function TierBlock({ verdict, children }: { verdict: Verdict; children?: React.ReactNode }) {
  return (
    <section aria-labelledby="tier-title" className={`tier-block tier-block-${verdict.tier}${children ? " out-of-date" : ""}`}>
      <h2 id="tier-title" className="visually-hidden">
        Oordeel
      </h2>
      <TierMark tier={verdict.tier} size="large" />
      {verdict.tier === "hard_no" && verdict.deal_breaker ? (
        <>
          <p className="tier-summary">
            Deal-breaker: <strong>{verdict.deal_breaker}</strong>
          </p>
          {verdict.deterministic && (
            <p className="muted">Deterministisch toegepast, geen model gebruikt.</p>
          )}
        </>
      ) : (
        verdict.summary && <p className="tier-summary">{verdict.summary}</p>
      )}
      {children}
    </section>
  );
}

const THEME_LABEL: Record<ThemeName, string> = {
  price: "Prijs en budget",
  house: "Woning en perceel",
  condition: "Staat en energie",
  location: "Ligging en omgeving",
};

const SIGN_LABEL: Record<VerdictTheme["sign"], string> = { pro: "Pluspunt", con: "Minpunt", unknown: "Onbekend" };

type ShowFlag = { fundaId: string; onShowFlag: (flagId: string) => void };

/** Why this tier: the thema's that decided it first, then the rest. A Harde afwijzing by rule and
 * Oordelen from before the thema's have prose instead. */
function Redenering({ verdict, ...show }: { verdict: Verdict } & ShowFlag) {
  const themes = verdict.themes ?? [];
  return (
    <section aria-labelledby="redenering-title">
      <h2 id="redenering-title">Redenering</h2>
      {verdict.reasoning && (
        <>
          <p className="prose">
            <SignaalText text={verdict.reasoning} flags={verdict.cited_flags} {...show} />
          </p>
          <SignaalChips flags={verdict.cited_flags} {...show} />
        </>
      )}
      <ThemeGroup title="Gaf de doorslag" themes={themes.filter((t) => t.decisive)} verdict={verdict} decisive {...show} />
      <ThemeGroup title="Woog minder zwaar" themes={themes.filter((t) => !t.decisive)} verdict={verdict} {...show} />
    </section>
  );
}

function ThemeGroup({
  title,
  themes,
  verdict,
  decisive,
  ...show
}: { title: string; themes: VerdictTheme[]; verdict: Verdict; decisive?: boolean } & ShowFlag) {
  if (themes.length === 0) return null;
  const cited = verdict.cited_flags;
  return (
    <div className={`thema-group${decisive ? " decisive" : ""}`}>
      <h3>{title}</h3>
      <ul className="themas">
        {themes.map((theme) => (
          <li key={theme.theme}>
            <p className="thema-label">{THEME_LABEL[theme.theme]}</p>
            <SignGlyph sign={theme.sign} />
            <div className="thema-body">
              <h4>
                <span className="visually-hidden">{SIGN_LABEL[theme.sign]}: </span>
                <SignaalText text={theme.heading} flags={cited} {...show} />
              </h4>
              <p>
                <SignaalText text={theme.text} flags={cited} {...show} />
              </p>
              <SignaalChips flags={cited.filter((flag) => theme.flags.includes(flag.id))} {...show} />
            </div>
          </li>
        ))}
      </ul>
    </div>
  );
}

function SignGlyph({ sign }: { sign: VerdictTheme["sign"] }) {
  if (sign !== "unknown") return <FlagGlyph flagClass={sign} />;
  return (
    <span className="flag-glyph flag-glyph-unknown" aria-hidden="true">
      ?
    </span>
  );
}

function SignaalChips({ flags, ...show }: { flags: CitedFlag[] } & ShowFlag) {
  if (flags.length === 0) return null;
  return (
    <ul className="signaal-chips" aria-label="Signalen">
      {flags.map((flag) => (
        <li key={flag.id}>
          <SignaalChip flag={flag} {...show} />
        </li>
      ))}
    </ul>
  );
}

/** Openingsbod to Maximumbod as one stretch, with the asking price and the Verwachte verkoopprijs on
 * the same line: where the bid starts, where it must stop, and what it is read against. Older
 * Verdicts, made before the Verwachte verkoopprijs, show the comparables' value instead. */
function BidScale({ advice }: { advice: BidAdvice }) {
  const { opening_bid: opening, walk_away_maximum: maximum } = advice;
  if (opening === null || maximum === null) return null;
  const markers: ScaleMarker[] = [
    { label: "Openingsbod", value: opening },
    { label: "Maximumbod", value: maximum },
  ];
  if (advice.asking_price !== null) markers.push({ label: "Vraagprijs", value: advice.asking_price, primary: true });
  const comparables = advice.comparables?.comparables_value;
  if (advice.expected_sale_price != null) {
    markers.push({ label: "Verwachte verkoopprijs", value: advice.expected_sale_price });
  } else if (comparables != null) {
    markers.push({ label: "Vergelijkbaar", value: comparables });
  }
  return (
    <div className="bid-scale">
      <PriceScale
        label="Biedruimte"
        markers={markers}
        span={{
          from: opening,
          to: maximum,
          label: `biedruimte ${euro.format(maximum - opening)}`,
          tone: "neutral",
        }}
      />
    </div>
  );
}

function Biedadvies({
  advice,
  rulesYear,
  rates,
  deviationReason,
}: {
  advice: BidAdvice;
  rulesYear: number;
  rates: RouteRates | null;
  deviationReason: React.ReactNode;
}) {
  const renovationDirect = advice.derivation?.renovation_direct ?? 0;
  const { opening_bid: opening, walk_away_maximum: maximum } = advice;
  // Without an Expected Sale Price there is nothing to bid on: the Voorwaarden only.
  const conditionsOnly = opening === null || maximum === null;
  // Verdicts from before the Expected Sale Price read headroom against the asking price.
  const judgedPrice = advice.expected_sale_price === undefined ? advice.asking_price : advice.expected_sale_price;
  const headroom = judgedPrice != null ? advice.affordable_maximum - judgedPrice : null;
  return (
    <section aria-labelledby="biedadvies-title">
      <h2 id="biedadvies-title">Biedadvies</h2>
      <BidScale advice={advice} />
      <div className="bid-vakken" role="group" aria-label="Bedragen">
        {!conditionsOnly && (
          <div className="figure" role="group" aria-labelledby="openingsbod-label">
            <p className="vak-label" id="openingsbod-label">Openingsbod</p>
            <p className="bid-amount num">{euro.format(opening)}</p>
            {aboveAsking(advice, opening) && (
              <p className="above-asking">
                {aboveAsking(advice, opening)}
                {prijsstellingOf(advice) === "laag ingezet" && ": laag ingezet, reken op overbieden"}
              </p>
            )}
            {advice.expected_sale_price != null && (
              <p className="beside-bid">
                Verwachte verkoopprijs <span className="num">{euro.format(advice.expected_sale_price)}</span>
              </p>
            )}
            <RichtbodNote advice={advice} deviationReason={deviationReason} />
          </div>
        )}
        {conditionsOnly ? (
          <div className="figure">
            <p className="vak-label">Maximumbod</p>
            <p className="muted">Haal vergelijkbare woningen op voor een Maximumbod.</p>
          </div>
        ) : (
        <div className="figure">
          <p className="vak-label">Maximumbod</p>
          <p className="bid-amount num">{euro.format(maximum)}</p>
          {advice.derivation?.weakly_grounded && (
            <p className="weak-grounding">{weakGroundingNote(advice.derivation)}</p>
          )}
          <details>
            <summary>Hoe berekend</summary>
            <ul className="evidence">
              <li>
                Betaalruimte: tot {euro.format(advice.affordable_maximum)}{" "}
                <span className="muted">
                  (koperprofiel en regels {rulesYear}, incl. kosten koper
                  {renovationDirect > 0 && (
                    <>, na aftrek van {euro.format(renovationDirect)} Direct nodig onderhoud</>
                  )}
                  )
                </span>
              </li>
              {rates && <li>Hypotheekrente: {routeRatesText(rates)}</li>}
              <li>
                Vergelijkbare woningen:{" "}
                {advice.comparables ? (
                  <>
                    {advice.comparables.comparables_value !== null &&
                      `waarde ${euro.format(advice.comparables.comparables_value)} `}
                    <span className="muted">({coverageNote(advice.comparables)})</span>
                  </>
                ) : (
                  <span className="muted">niet meegenomen in dit oordeel</span>
                )}
              </li>
              {advice.derivation ? (
                <>
                  {basisLine(advice, advice.derivation) && <li>{basisLine(advice, advice.derivation)}</li>}
                  {marginSourceLine(advice.derivation) && <li>{marginSourceLine(advice.derivation)}</li>}
                  <li>{bindingLine(maximum, advice.derivation)}</li>
                </>
              ) : (
                <li>
                  <LegacyBindingLimit advice={advice} maximum={maximum} />
                </li>
              )}
            </ul>
          </details>
        </div>
        )}
        <div className="figure">
          <p className="vak-label">Voorwaarden</p>
          {advice.conditions.length === 0 ? (
            <p className="muted">Geen voorwaarden geadviseerd.</p>
          ) : (
            <ul className="conditions">
              {advice.conditions.map((condition) => (
                <li key={condition}>
                  <Square size={15} aria-hidden="true" className="inline-icon" />
                  {condition}
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>
      {!conditionsOnly && (
      <dl className="figures bid-context">
        <MonthlyFigure
          label={advice.expected_sale_price === undefined ? "vraagprijs" : "verwachte verkoopprijs"}
          gross={advice.monthly_cost_at_expected_sale_price ?? advice.monthly_cost_at_asking_price ?? null}
          net={advice.monthly_cost_net_at_expected_sale_price ?? advice.monthly_cost_net_at_asking_price}
        />
        <MonthlyFigure
          label="Maximumbod"
          gross={advice.monthly_cost_at_walk_away_maximum}
          net={advice.monthly_cost_net_at_walk_away_maximum}
        />
        <div className="figure">
          <dt>{advice.expected_sale_price === undefined ? "Ruimte boven vraag" : "Ruimte boven verwachte prijs"}</dt>
          <dd className="num">
            {headroom === null ? "–" : signedEuro(headroom)}
          </dd>
        </div>
      </dl>
      )}
      <p className="muted rules-year">Regels {rulesYear}</p>
    </section>
  );
}

/** Verkocht onder voorbehoud: no Openingsbod or Richtbod, the conditions and a note. */
function VoorbehoudBiedadvies({ advice }: { advice: BidAdvice }) {
  return (
    <section aria-labelledby="biedadvies-title">
      <h2 id="biedadvies-title">Biedadvies</h2>
      <p role="status" className="status-banner">
        <strong>Verkocht onder voorbehoud:</strong> geen Openingsbod of Richtbod, alleen voorwaarden.
      </p>
      {advice.conditions.length === 0 ? (
        <p className="muted">Geen voorwaarden geadviseerd.</p>
      ) : (
        <ul className="conditions">
          {advice.conditions.map((condition) => (
            <li key={condition}>
              <Square size={15} aria-hidden="true" className="inline-icon" />
              {condition}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

/** "12,4% boven de vraagprijs" when a bid lies above the asking price, so the buyer sees it plainly. */
function aboveAsking(advice: BidAdvice, amount: number): string | null {
  const asking = advice.asking_price;
  if (!asking || amount <= asking) return null;
  return `${percent((amount - asking) / asking)} boven de vraagprijs`;
}

/** The Prijsstelling the Richtbod was derived from; older Verdicts stored it as a `label`. */
function prijsstellingOf(advice: BidAdvice): string | null {
  const component = advice.guide_bid?.breakdown.prijsstelling;
  return component?.prijsstelling ?? component?.label ?? null;
}

// Older Verdicts may carry `asking_price`: the Richtbod was capped there until ADR-0005 dropped it.
const CAPPED_BY_COPY = {
  asking_price: "Begrensd door de vraagprijs.",
  walk_away_maximum: "Begrensd door het Maximumbod.",
};

/** Labels of the Richtbod's discount components; a new component adds a line here. */
const DISCOUNT_COMPONENT_LABELS: Record<string, string> = {
  prijsstelling: "Prijsstelling",
  days_on_market: "Dagen te koop",
  price_reduction: "Prijsverlaging",
};

/** A discount component in words: "hoog ingezet", "130 dagen", "van € 625.000 naar € 595.000".
 * Older Verdicts stored the words as `label`. */
function componentDetail(key: string, component: GuideBidComponent): string | null {
  if (component.label !== undefined) return component.label;
  if (key === "prijsstelling") return component.prijsstelling ?? null;
  if (key === "days_on_market" && component.days !== undefined) return `${component.days} dagen`;
  if (key === "price_reduction") {
    if (!component.reduced) return "geen";
    if (component.first_asking_price == null || component.asking_price == null) return null;
    return `van ${euro.format(component.first_asking_price)} naar ${euro.format(component.asking_price)}`;
  }
  return null;
}

/** The Richtbod under the Openingsbod when they differ, with the model's reason, and always how the
 * Richtbod came about: one line per discount component. */
function RichtbodNote({ advice, deviationReason }: { advice: BidAdvice; deviationReason: React.ReactNode }) {
  const guide = advice.guide_bid;
  if (!guide) return null;
  const differs = guide.value !== advice.opening_bid;
  return (
    <>
      {differs && (
        <p className="richtbod">
          Richtbod <span className="num">{euro.format(guide.value)}</span>
          {aboveAsking(advice, guide.value) && ` (${aboveAsking(advice, guide.value)})`}
          {deviationReason && <span className="muted">: {deviationReason}</span>}
        </p>
      )}
      {guide.weakly_grounded && (
        <p className="weak-grounding">
          Zwak onderbouwd: het Richtbod rust op een verwachte verkoopprijs uit de WOZ-waarde.
        </p>
      )}
      <details>
        <summary>Hoe het Richtbod is berekend</summary>
        <ul className="evidence">
          <li>
            Richtbod {euro.format(guide.value)} = verwachte verkoopprijs min {percent(guide.discount)} korting, naar
            beneden afgerond.
          </li>
          {Object.entries(guide.breakdown).map(([key, component]) => (
            <li key={key}>
              {DISCOUNT_COMPONENT_LABELS[key] ?? key}
              {componentDetail(key, component) ? `: ${componentDetail(key, component)}` : ""},{" "}
              {percent(component.discount)}
            </li>
          ))}
          {guide.tempo_known === false && (
            <li>Tempo onbekend: geen prijshistorie, dus geen korting voor dagen te koop of prijsverlaging.</li>
          )}
          {guide.discount_capped && <li>De korting is begrensd op het maximum.</li>}
          {guide.capped_by && <li>{CAPPED_BY_COPY[guide.capped_by]}</li>}
          <li>Het Openingsbod blijft binnen {percent(guide.band)} van het Richtbod.</li>
        </ul>
      </details>
    </>
  );
}

const percent = (share: number) => `${(Math.round(share * 1000) / 10).toLocaleString("nl-NL")}%`;

/** Per basis of the Walk-away Maximum: its name in a calculation line and mid-sentence, the figure
 * it rests on, and the note shown next to a weakly grounded Maximumbod. */
type BasisLabels = {
  line: string;
  noun: string;
  value: (advice: BidAdvice) => number | null | undefined;
  weak: string;
};

/** The basis of the Walk-away Maximum: stored on older Verdicts only, else the Expected Sale Price. */
const basisOf = (derivation: WalkAwayDerivation): WalkAwayBasis => derivation.basis ?? "expected_sale_price";

/** The premium over the basis; older Verdicts called it `margin`. */
const premiumOf = (derivation: WalkAwayDerivation): number | null => derivation.premium ?? derivation.margin ?? null;

const BASIS_LABELS: Record<WalkAwayBasis, BasisLabels> = {
  expected_sale_price: {
    line: "Verwachte verkoopprijs",
    noun: "verwachte verkoopprijs",
    value: (advice) => advice.expected_sale_price,
    weak: "Zwak onderbouwd: de verwachte verkoopprijs rust op de WOZ-waarde, niet op vergelijkbare woningen.",
  },
  comparables: {
    line: "Vergelijkbare woningen",
    noun: "vergelijkbare woningen",
    value: (advice) => advice.comparables?.comparables_value,
    weak: "",
  },
  asking_price: {
    line: "Vraagprijs",
    noun: "vraagprijs",
    value: (advice) => advice.asking_price,
    weak: "Zwak onderbouwd: te weinig vergelijkbare woningen, dus gebaseerd op de vraagprijs in plaats van op wat de woning waard is.",
  },
  affordability: {
    line: "Betaalruimte",
    noun: "betaalruimte",
    value: (advice) => advice.affordable_maximum,
    weak: "Zwak onderbouwd: geen vergelijkbare woningen en geen vraagprijs, dus alleen begrensd door je betaalruimte.",
  },
};

/** Said next to the Maximumbod, not tucked into "Hoe berekend": without comparables it is a guess. */
function weakGroundingNote(derivation: WalkAwayDerivation): string {
  return BASIS_LABELS[basisOf(derivation)].weak;
}

/** "Verwachte verkoopprijs € 595.000 − € 6.000 Direct nodig + 5%: € 618.450": the basis, the
 * Direct nodig renovation cost taken off it, and its premium. */
function basisLine(advice: BidAdvice, derivation: WalkAwayDerivation): string | null {
  const premium = premiumOf(derivation);
  if (derivation.basis_maximum === null || premium === null) return null;
  const basis = BASIS_LABELS[basisOf(derivation)];
  const value = basis.value(advice);
  if (value == null) return null;
  const renovation = derivation.renovation_direct
    ? ` − ${euro.format(derivation.renovation_direct)} Direct nodig`
    : "";
  return `${basis.line} ${euro.format(value)}${renovation} + ${percent(premium)}: ${euro.format(derivation.basis_maximum)}`;
}

const HOUSE_LABELS: Record<string, string> = {
  appartement: "een appartement",
  tussenwoning: "een tussenwoning",
  hoekwoning: "een hoekwoning",
  twee_onder_een_kap: "een twee-onder-een-kapwoning",
  vrijstaand: "een vrijstaande woning",
};

/** "Marge: gemiddeld overbod voor een tussenwoning (NVM …, 2e kwartaal 2026)". */
function marginSourceLine(derivation: WalkAwayDerivation): string | null {
  const source = derivation.margin_source;
  const premium = premiumOf(derivation);
  if (!source || premium === null) return null;
  const house = source.house_type ? (HOUSE_LABELS[source.house_type] ?? source.house_type) : "alle woningen";
  return `Marge ${percent(premium)}: gemiddeld overbod voor ${house} (${source.source}, ${source.period}).`;
}

/** Which of the two set the Maximumbod: its basis plus margin, or the betaalruimte. */
function bindingLine(walkAwayMaximum: number, derivation: WalkAwayDerivation): string {
  const maximum = euro.format(walkAwayMaximum);
  if (basisOf(derivation) === "affordability") return `Maximumbod: de betaalruimte, ${maximum}.`;
  const basis = BASIS_LABELS[basisOf(derivation)].noun;
  return derivation.binding === "basis"
    ? `Maximumbod: de ${basis} plus marge, ${maximum}, onder de betaalruimte.`
    : `Maximumbod: de betaalruimte, ${maximum}, lager dan de ${basis} plus marge.`;
}

/** For older Verdicts whose model proposed the Maximumbod: names the lowest limit it stayed under. */
function LegacyBindingLimit({ advice, maximum }: { advice: BidAdvice; maximum: number }) {
  const comparables = advice.comparables?.maximum ?? null;
  const byComparables = comparables !== null && comparables < advice.affordable_maximum;
  const limit = byComparables ? comparables : advice.affordable_maximum;
  const below = limit - maximum;
  return (
    <>
      Laagste grens: {byComparables ? "vergelijkbare woningen" : "betaalruimte"}, {euro.format(limit)}.{" "}
      {below > 0
        ? `Het Maximumbod blijft daar ${euro.format(below)} onder.`
        : "Het Maximumbod is gelijk aan die grens."}
    </>
  );
}

/** Net of hypotheekrenteaftrek with gross beneath; Verdicts from before net costs show gross only. */
function MonthlyFigure({ label, gross, net }: { label: string; gross: number | null; net?: number | null }) {
  if (net == null) return <BidFigure label={`Maandlasten bij ${label}`} amount={gross} perMonth />;
  return (
    <div className="figure">
      <dt>Netto maandlasten bij {label}</dt>
      <dd className="num">{euro.format(net)} p/m</dd>
      {gross !== null && <dd className="muted note">bruto {euro.format(gross)} p/m</dd>}
    </div>
  );
}

function BidFigure({ label, amount, perMonth }: { label: string; amount: number | null; perMonth?: boolean }) {
  return (
    <div className="figure">
      <dt>{label}</dt>
      <dd className="num">{amount === null ? "–" : `${euro.format(amount)}${perMonth ? " p/m" : ""}`}</dd>
    </div>
  );
}

function VersieStempel({ verdicts }: { verdicts: Verdict[] }) {
  const [latest, ...older] = verdicts;
  return (
    <section aria-labelledby="versie-title">
      <h2 id="versie-title">Versie</h2>
      <p>
        <VersionLine verdict={latest} />
      </p>
      {older.length > 0 && (
        <details>
          <summary>Eerdere oordelen ({older.length})</summary>
          <ol className="verdict-history">
            {older.map((verdict, index) => (
              <li key={verdict.id}>
                <VersionLine verdict={verdict} />
                <br />
                <span className="muted">{describeChange(verdict, verdicts[index])}</span>
              </li>
            ))}
          </ol>
        </details>
      )}
    </section>
  );
}

function VersionLine({ verdict }: { verdict: Verdict }) {
  const from = verdict.built_from;
  return (
    <>
      <strong>Versie {verdict.version}</strong> · {dateTime.format(new Date(verdict.created_at))} ·{" "}
      {TIER_LABEL[verdict.tier]} · Dossier momentopname {from.snapshot_id} · Koperprofiel versie{" "}
      {from.profile_version ?? "–"} · Regelset {from.flag_rules_version}, regels {from.rules_year} ·{" "}
      {from.model ? `Model ${from.model}` : "Geen model"}
    </>
  );
}

/** "Was Overwegen, nu Zeker kopen: koperprofiel 1 → 2, Maximumbod +€ 10.000". */
function describeChange(older: Verdict, newer: Verdict): string {
  const parts: string[] = [];
  if (older.built_from.profile_version !== newer.built_from.profile_version) {
    parts.push(`koperprofiel ${older.built_from.profile_version} → ${newer.built_from.profile_version}`);
  }
  if (older.built_from.snapshot_id !== newer.built_from.snapshot_id) parts.push("nieuwe momentopname");
  if (older.built_from.model !== newer.built_from.model) parts.push("ander model");
  const before = older.bid_advice?.walk_away_maximum;
  const after = newer.bid_advice?.walk_away_maximum;
  if (before != null && after != null && before !== after) {
    parts.push(`Maximumbod ${after > before ? "+" : "−"}${euro.format(Math.abs(after - before))}`);
  }
  const tiers =
    older.tier === newer.tier
      ? `Bleef ${TIER_LABEL[older.tier]}`
      : `Was ${TIER_LABEL[older.tier]}, daarna ${TIER_LABEL[newer.tier]}`;
  return parts.length > 0 ? `${tiers}: ${parts.join(", ")}` : tiers;
}
