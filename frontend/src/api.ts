import type { DebtCost } from "./profile";

export type Snapshot = {
  id: number;
  fetched_at: string;
  raw_status: string;
  status: string;
  address: string | null;
  city: string | null;
  asking_price: number | null;
  living_area: number | null;
  plot_area: number | null;
  energy_label: string | null;
  photo_urls: string[];
  /** The photos the app keeps, in listing order; absent on snapshots stored before photos were kept. */
  photos?: CasePhoto[];
  /** How the snapshot came in; absent on snapshots stored before manual entry existed. */
  entry?: "fetched" | "manual";
  price_history: { date: string | null; price: number | null }[];
};

/** Verdict tiers in their sort order. `null` until a Verdict exists (a Hard no comes from the Case). */
export type Tier = "must_buy" | "consider" | "skip" | "hard_no";

/** One Listing's row in the comparison view, read off its snapshots and Case. */
export type Comparison = {
  tier: Tier | null;
  hard_no_reason: string | null;
  status: string;
  status_change: { from: string; to: string } | null;
  asking_price: number | null;
  previous_asking_price: number | null;
  /** Living area, plot area and energielabel as the Dossier counts them: a Correctie goes first. */
  living_area: number | null;
  plot_area: number | null;
  /** `official`: from the register; `corrected`: the household's Correctie. */
  energy_label: { value: string; official: boolean; corrected: boolean } | null;
  asking_vs_woz_percent: number | null;
  asking_vs_comparables_percent: number | null;
  /** The Prijsstelling as a percentage: the asking price against the Expected Sale Price. */
  asking_vs_expected_percent: number | null;
  /** What the house is expected to sell for; null when it cannot be judged. */
  expected_sale_price: number | null;
  /** Betaalruimte above (+) or short of (−) the Expected Sale Price. */
  headroom: number | null;
  /** The Renovation Estimate's Direct nodig total. */
  renovation_direct: RenovationTotal;
  flag_counts: { pro: number; con: number; risk: number };
  stale_count: number;
  /** Per Source with Stale facts, oldest fetch first. */
  stale_sources: StaleSource[];
  last_fetched_at: string;
};

/** A Source whose facts are Stale: refetching it clears them. */
export type StaleSource = {
  source: string;
  facts: number;
  fetched_at: string;
  ttl_days: number;
};

export type Listing = {
  funda_id: string;
  url: string;
  archived: boolean;
  snapshots: Snapshot[];
  comparison: Comparison;
};

/** How long a request may take before the UI gives up and shows an error, per kind of work. */
export const TIMEOUT_MS = {
  /** Reads and quick checks. */
  quick: 10_000,
  /** A Listing or Source fetch: provider, Sources, photo download and Observations. */
  capture: 180_000,
  /** A model call over the Case, photos or a Document. */
  model: 300_000,
} as const;

/**
 * `fetch` that rejects after `timeoutMs`, so a backend that accepts the connection but never
 * answers ends in the caller's error state instead of an endless spinner or disabled button.
 */
export function apiFetch(path: string, init: RequestInit = {}, timeoutMs: number = TIMEOUT_MS.quick) {
  const timeout = AbortSignal.timeout(timeoutMs);
  const signal = init.signal ? AbortSignal.any([init.signal, timeout]) : timeout;
  return fetch(path, { ...init, signal });
}

export type CaptureError =
  | { kind: "bad_url" }
  | { kind: "listing_removed" }
  | { kind: "provider_blocked" }
  | { kind: "already_captured"; fundaId: string }
  | { kind: "no_response" }
  | { kind: "unknown" };

/** All Listings, archived ones included: the view hides those unless asked. */
export async function fetchListings(): Promise<Listing[]> {
  const response = await apiFetch("/api/listings?include_archived=true");
  if (!response.ok) throw new Error("listings unavailable");
  return response.json();
}

async function setArchived(fundaId: string, action: "archive" | "restore"): Promise<Listing> {
  const response = await apiFetch(`/api/listings/${fundaId}/${action}`, { method: "POST" });
  if (!response.ok) throw new Error(`${action} unavailable`);
  return response.json();
}

export const archiveListing = (fundaId: string) => setArchived(fundaId, "archive");
export const restoreListing = (fundaId: string) => setArchived(fundaId, "restore");

async function post(path: string, body?: unknown): Promise<Listing | CaptureError> {
  let response: Response;
  try {
    response = await apiFetch(
      path,
      {
        method: "POST",
        headers: body ? { "Content-Type": "application/json" } : undefined,
        body: body ? JSON.stringify(body) : undefined,
      },
      TIMEOUT_MS.capture,
    );
  } catch {
    return { kind: "no_response" };
  }
  try {
    const payload = await response.json();
    if (response.ok) return payload as Listing;
    if (payload.code === "already_captured") {
      return { kind: "already_captured", fundaId: payload.funda_id };
    }
    if (["bad_url", "listing_removed", "provider_blocked"].includes(payload.code)) {
      return { kind: payload.code } as CaptureError;
    }
  } catch {
    // fall through to unknown
  }
  return { kind: "unknown" };
}

export const captureListing = (url: string) => post("/api/listings", { url });

/** The steps of a capture or refetch, in the order the backend runs them. */
export const CAPTURE_STEPS = ["listing", "photos", "sources", "observations", "brochure"] as const;
export type CaptureStep = (typeof CAPTURE_STEPS)[number];
export type RunningCapture = { funda_id: string; url: string; step: CaptureStep };

/** Captures and refetches the backend is still running, each at its current step. */
export async function fetchRunningCaptures(): Promise<RunningCapture[]> {
  const response = await apiFetch("/api/listings/captures");
  if (!response.ok) throw new Error("captures unavailable");
  return response.json();
}
export const refetchListing = (fundaId: string) => post(`/api/listings/${fundaId}/refetch`);

export type ManualEntryError =
  | { kind: "bad_url" }
  | { kind: "already_captured"; fundaId: string }
  | { kind: "not_an_image" }
  | { kind: "invalid"; errors: Record<string, string> }
  | { kind: "unknown" };

/** Fallback when fetching is blocked: the form's fields and photos as multipart form data. */
export async function enterListing(form: FormData): Promise<Listing | ManualEntryError> {
  try {
    const response = await apiFetch("/api/listings/manual", { method: "POST", body: form }, TIMEOUT_MS.capture);
    const payload = await response.json();
    if (response.ok) return payload as Listing;
    if (payload.code === "already_captured") return { kind: "already_captured", fundaId: payload.funda_id };
    if (payload.code === "bad_url" || payload.code === "not_an_image") return { kind: payload.code };
    if (Array.isArray(payload.errors)) {
      const errors: Record<string, string> = {};
      for (const { field, message } of payload.errors as { field: string; message: string }[]) {
        errors[field] = message;
      }
      return { kind: "invalid", errors };
    }
  } catch {
    // fall through to unknown
  }
  return { kind: "unknown" };
}

export function isCaptureError(result: Listing | CaptureError): result is CaptureError {
  return "kind" in result;
}

export type ListingFact = {
  key: string;
  value: string | number;
  provenance: "listing";
  fetched_at: string;
};

/** The Listing facts the Case computes with, which a Correction may set. */
export const CORRECTABLE_KEYS = [
  "living_area",
  "plot_area",
  "rooms",
  "bedrooms",
  "construction_year",
  "house_type",
  "energy_label",
  "ownership_situation",
] as const;
export type CorrectableKey = (typeof CORRECTABLE_KEYS)[number];

/** The household's own value for a Listing fact, with why; it outranks every other value for that
 * fact. `original` is the value it replaces (null when the Listing leaves the fact out), and
 * `listing_changed` says the Listing's value has moved since the Correction was made. */
export type CorrectionFact = {
  key: CorrectableKey;
  value: string | number;
  provenance: "correction";
  explanation: string;
  corrected_at: string;
  original:
    | { value: string | number; provenance: "listing"; fetched_at: string }
    | { value: string; provenance: "source"; source: string; fetched_at: string }
    | { value: null; provenance: null };
  listing_changed: boolean;
};

export type SourceTrust = "official" | "third_party";

/** A nearby Listing from the comparables Source; prices are its (last) asking price. */
export type Comparable = {
  funda_id: string;
  address: string | null;
  city: string | null;
  asking_price: number | null;
  living_area: number | null;
  raw_status: string | null;
  recently_sold: boolean;
  url: string | null;
};

export type CommuteMode = "car" | "bike";

/** Travel time to one Koperprofiel commute destination: the faster of car and bike counts; public
 * transport is not included. */
export type CommuteTravel = {
  destination: string;
  minutes: number;
  mode: CommuteMode;
  minutes_by_mode: Partial<Record<CommuteMode, number>>;
  public_transport: false;
};

/** A commute destination the Source could not place or route: shown as unknown, never judged. */
export type CommuteUnknown = {
  destination: string;
  minutes: null;
  unavailable: "destination_not_found" | "no_route";
};

export type CommuteFact = CommuteTravel | CommuteUnknown;

export type SourceFact = {
  key: string;
  value: string | number | Comparable | CommuteFact;
  as_of: string | null;
  provenance: "source";
  source: string;
  trust: SourceTrust;
  fetched_at: string;
  ttl_days: number | null;
  stale: boolean;
};

/** What a Finding is about; mirrors the backend's topic list. */
export type FindingTopic =
  | "asbestos"
  | "leak"
  | "solar_lease"
  | "erfpacht"
  | "subsidy"
  | "stays_or_goes"
  | "foundation"
  | "boiler_old"
  | "wiring_old"
  | "other";

/** A seller-stated fact from a Document, with the page it is on. */
export type FindingFact = {
  key: FindingTopic;
  /** Whether the seller states it applies. */
  value: boolean;
  statement: string;
  /** The words on the page the Finding rests on, as the model quoted them. */
  quote: string | null;
  page: number;
  /** The quote was found on the cited page; false when the page has no text to check (a scan). */
  verified: boolean;
  provenance: "finding";
  seller_stated: true;
  document_id: number;
  document_name: string;
  extracted_at: string;
};

export type DocumentStatus = "pending" | "analysed" | "unreadable" | "not_analysed" | "download_failed";

/** A Document as the Case lists it. */
export type CaseDocument = {
  id: number;
  name: string;
  kind: "user" | "brochure";
  status: DocumentStatus;
  reason: string | null;
  page_count: number | null;
  finding_count: number;
  rejected_findings: number;
  added_at: string;
  extracted_at: string | null;
};
/** A Listing photo kept by the app, numbered from 1; `url` is always the app's own. */
export type CasePhoto = { number: number; url: string };

/** Observation (Waarneming): estimated by the vision model from the cited photos. */
export type ObservationFact = {
  key: string;
  value: string | number | boolean;
  note: string | null;
  photos: CasePhoto[];
  provenance: "observation";
  estimated: true;
  extracted_at: string;
  model: string | null;
};

export type ObservationStatus = {
  status: "succeeded" | "failed" | "not_run" | "no_photos";
  reason: string | null;
  attempted_at: string | null;
  model: string | null;
};

export type CaseFact = ListingFact | CorrectionFact | SourceFact | ObservationFact | FindingFact;

export type SourceStatus = {
  source: string;
  status: "succeeded" | "failed" | "skipped";
  reason: string | null;
  attempted_at: string | null;
  trust: SourceTrust;
};

export type Metrics = {
  energy_label_check: {
    listing: string;
    register: string;
    matches: boolean;
    provenance: "computed";
  } | null;
  asking_vs_woz: {
    asking_price: number;
    woz_value: number;
    woz_as_of: string;
    difference: number;
    percent: number;
    /** The WOZ value brought from its peildatum to today with the CBS price index; null when the
     * peildatum is outside the series. */
    indexed: {
      woz_value: number;
      index_from: string;
      index_to: string;
      difference: number;
      percent: number;
      source: string;
    } | null;
    provenance: "computed";
  } | null;
  asking_vs_comparables: AskingVsComparables;
  expected_sale_price: ExpectedSalePrice;
  /** Prijsstelling; null without an asking price or an Expected Sale Price. */
  asking_vs_expected: AskingVsExpected | null;
  /** Koperprofiel commute destinations with no travel time for their current address (added, or
   * address changed since the last fetch): not judged until the commute Source is fetched again. */
  commute_coverage: { not_fetched: string[]; provenance: "computed" } | null;
};

/** What the house is expected to sell for, from evidence independent of its asking price: the
 * comparables plus the average overbid (strong), else the indexed WOZ value (weak), else nothing. */
export type ExpectedSalePrice = {
  value: number | null;
  basis: "comparables" | "woz" | null;
  weakly_grounded: boolean | null;
  overbid: { value: number; house_type: string | null; source: string; period: string } | null;
  /** Interquartile range of the comparables; null on the WOZ basis. */
  low: number | null;
  high: number | null;
  provenance: "computed";
};

export type Prijsstelling = "hoog ingezet" | "marktconform" | "laag ingezet";

/** How the seller priced the house against its Expected Sale Price. Information only. */
export type AskingVsExpected = {
  asking_price: number;
  expected_sale_price: number;
  difference: number;
  percent: number;
  prijsstelling: Prijsstelling;
  band: number;
  provenance: "computed";
};

/** Coverage says plainly whether comparables were fetched and whether there are enough to lean on. */
export type ComparablesCoverage = "not_fetched" | "none" | "thin" | "sufficient";

export type AskingVsComparables = {
  coverage: ComparablesCoverage;
  count: number;
  min_count: number;
  /** Compared within the same soort woning, the same kind (apartment or house), or unfiltered when
   * the woning's own type is unknown. */
  matched_on: "house_type" | "object_type" | null;
  /** Comparables left out for being another type. */
  excluded: number;
  price_per_m2: number | null;
  median_price_per_m2: number | null;
  percent: number | null;
  comparables_value: number | null;
  provenance: "computed";
};

export type Affordability = {
  max_mortgage: number;
  /** Per debt in the Koperprofiel: its toetslast per month and the leenruimte it costs. */
  debts: DebtCost[];
  energy_label_bonus: number;
  equity: number;
  /** Extra borrowing capacity for a single adult (alleenstaandenbonus). */
  single_bonus: number;
  /** What an NHG loan includes as standard for energy measures on a label E, F or G house; named,
   * not counted in the other figures. */
  nhg_energy_measures: number;
  kosten_koper: { transfer_tax: number; fixed_costs: number; nhg_fee: number; total: number } | null;
  /** What the lender lends at the Expected Sale Price: at most the price itself. */
  mortgage_needed: number | null;
  /** What own funds lack for kosten koper and renovation, since the mortgage stops at the price. */
  own_funds_shortfall: number | null;
  /** Whether the mortgage needed fits under the NHG limit, and the rate its cost is worked out at. */
  nhg: boolean | null;
  /** Where that rate came from: the Case's `rules.rates`. */
  mortgage_rate: number | null;
  /** Gross annuity of the mortgage needed at the Expected Sale Price. */
  monthly_cost: number | null;
  /** The same, net of hypotheekrenteaftrek and eigenwoningforfait in the first year. */
  monthly_cost_net: number | null;
  /** Affordable maximum minus the Expected Sale Price; null without one. */
  headroom: number | null;
  /** Highest purchase price the household can pay, kosten koper included, after setting aside
   * `renovation_direct`. */
  affordable_maximum: number;
  /** The Renovation Estimate's Direct nodig midpoint, taken from the available funds. */
  renovation_direct: number;
  /** The energielabel the borrowing capacity was computed with (register over Listing). */
  energy_label: string | null;
  provenance: "computed";
  computed_on: string;
};

export type Evidence = {
  key: string;
  value: string | number | boolean | string[] | null;
  provenance: string;
  fetched_at?: string | null;
  /** Findings only: the Document and page the evidence is on. */
  page?: number;
  document_id?: number;
  document_name?: string;
  statement?: string;
  /** Observations only: estimated, with the photos they were read from. */
  estimated?: boolean;
  photos?: CasePhoto[];
  /** Commute travel time only: the destination and the modes behind `value`. */
  commute?: CommuteTravel;
};

export type FlagClass = "pro" | "con" | "risk";

export type Flag = {
  id: string;
  rule_id: string;
  rule_version: number;
  class: FlagClass;
  title: string;
  /** What the Signaal means, in Dutch. */
  explanation: string | null;
  evidence: Evidence[];
};

export type HardNo = { tier: "hard_no"; deal_breaker: string; flag_id: string };

export type Case = {
  funda_id: string;
  built_from: {
    snapshot_id: number;
    profile_version: number | null;
    flag_rules_version: number;
    cost_table_version: number;
    observation_run: number | null;
    documents: { id: number; sha256: string | null; status: DocumentStatus }[];
  };
  facts: CaseFact[];
  sources: SourceStatus[];
  photos: CasePhoto[];
  observations: ObservationStatus;
  documents: CaseDocument[];
  metrics: Metrics;
  affordability: Affordability | null;
  renovation_estimate: RenovationEstimate;
  flags: Flag[];
  hard_no: HardNo | null;
  rules: Rules;
};

/** Which year's lending norms the affordability rests on: the year of the expected levering. */
export type Rules = {
  /** Version of the affordability rule table; a new one makes earlier Verdicts achterhaald. */
  version: number;
  year: number;
  /** False when no table exists yet for the year of the expected levering. */
  is_current_year: boolean;
  levering_on: string;
  market_rate_as_of: string;
  rates: RouteRates;
};

/** The rate a loan route rests on: the household's own offered rate, or the market snapshot of
 * `as_of`. */
export type RouteRate = {
  rate: number;
  source: "own" | "market";
  as_of: string | null;
  /** An own rate is a Buyer Profile value, the market snapshot a rule; absent on rates recorded with
   * a Verdict before provenance was added. */
  provenance?: "buyer_profile" | "rule";
  computed_at?: string;
};

/** Per loan route: with NHG and without. */
export type RouteRates = { nhg: RouteRate; no_nhg: RouteRate };

/** Direct nodig, Binnen 5 jaar, Optioneel. */
export type Urgency = "direct" | "within_5_years" | "optional";

export type RenovationTotal = { low: number; high: number; midpoint: number };

/** One priced item of the Renovation Estimate: an estimate, citing the facts that triggered it. */
export type RenovationItem = {
  id: string;
  label: string;
  urgency: Urgency;
  low: number;
  high: number;
  basis: "fixed" | "per_m2" | "size_band";
  /** No living area in the Listing: priced at the middle size. */
  size_assumed: boolean;
  /** A survey priced on the build year alone, not the repair. */
  inspection: boolean;
  source: string;
  price_year: number;
  estimated: true;
  evidence: Evidence[];
};

/** Inputs the Renovation Estimate had nothing from, so it may miss items. */
export type RenovationInput = "observations" | "vragenlijst" | "energielabel";

/** Verbouwingsraming: the same for every Koperprofiel; its Direct nodig midpoint lowers the
 * affordable maximum and the Walk-away Maximum. */
export type RenovationEstimate = {
  cost_table_version: number;
  items: RenovationItem[];
  classes: Record<Urgency, RenovationTotal>;
  direct_midpoint: number;
  missing_inputs: RenovationInput[];
  provenance: "computed";
  computed_at: string;
};

export async function fetchCase(fundaId: string): Promise<Case> {
  const response = await apiFetch(`/api/listings/${fundaId}/case`);
  if (!response.ok) throw new Error("case unavailable");
  return response.json();
}

/** Manually refetch one Source; returns the rebuilt Case. Nothing refetches by itself. */
export async function refetchSource(fundaId: string, source: string): Promise<Case> {
  // Comparables fetch several Listings in one go, so this gets the capture budget.
  const response = await apiFetch(
    `/api/listings/${fundaId}/sources/${source}/refetch`,
    { method: "POST" },
    TIMEOUT_MS.capture,
  );
  if (!response.ok) throw new Error("source refetch unavailable");
  return response.json();
}

export type CorrectionError = "invalid_value" | "explanation_required" | "unavailable";

/** Set the household's own value for a fact; returns the rebuilt Case, or why it was refused. */
export async function correctFact(
  fundaId: string,
  key: CorrectableKey,
  value: string | number,
  explanation: string,
): Promise<Case | { error: CorrectionError }> {
  const response = await apiFetch(`/api/listings/${fundaId}/corrections/${key}`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ value, explanation }),
  });
  if (response.ok) return response.json();
  const code = response.status === 422 ? ((await response.json()) as { code?: string }).code : undefined;
  return { error: code === "invalid_value" || code === "explanation_required" ? code : "unavailable" };
}

/** Keep a Correction after the advertentie moved: the notice goes and the Oordeel stays current. */
export async function keepCorrection(fundaId: string, key: CorrectableKey): Promise<Case> {
  const response = await apiFetch(`/api/listings/${fundaId}/corrections/${key}/keep`, { method: "POST" });
  if (!response.ok) throw new Error("correction not kept");
  return response.json();
}

/** Remove a Correction: the Listing's value counts again. Returns the rebuilt Case. */
export async function removeCorrection(fundaId: string, key: CorrectableKey): Promise<Case> {
  const response = await apiFetch(`/api/listings/${fundaId}/corrections/${key}`, { method: "DELETE" });
  if (!response.ok) throw new Error("correction removal failed");
  return response.json();
}

const documentsPath = (fundaId: string) => `/api/listings/${fundaId}/documents`;

async function sendDocument(path: string, method: "POST" | "PUT", file: File): Promise<void> {
  const form = new FormData();
  form.append("file", file);
  const response = await apiFetch(path, { method, body: form }, TIMEOUT_MS.model);
  if (!response.ok) throw new Error("document upload failed");
}

/** Upload a Document; its Findings are extracted before this resolves. */
export const uploadDocument = (fundaId: string, file: File) =>
  sendDocument(documentsPath(fundaId), "POST", file);

/** Re-upload: the file replaces the Document and its Findings. */
export const replaceDocument = (fundaId: string, documentId: number, file: File) =>
  sendDocument(`${documentsPath(fundaId)}/${documentId}`, "PUT", file);

export async function removeDocument(fundaId: string, documentId: number): Promise<void> {
  const response = await apiFetch(`${documentsPath(fundaId)}/${documentId}`, { method: "DELETE" });
  if (!response.ok) throw new Error("document removal failed");
}

/** Retry a Document that was not analysed, or a brochure whose download failed. */
export async function analyseDocument(fundaId: string, documentId: number): Promise<void> {
  const response = await apiFetch(`${documentsPath(fundaId)}/${documentId}/analyse`, { method: "POST" }, TIMEOUT_MS.model);
  if (!response.ok) throw new Error("document analysis failed");
}

/** The Document itself, served only to this app; `page` opens it at that page. */
export const documentFileUrl = (fundaId: string, documentId: number, page?: number) =>
  `${documentsPath(fundaId)}/${documentId}/file${page ? `#page=${page}` : ""}`;

/** Re-run the vision model over the latest snapshot's photos; returns the rebuilt Case. */
export async function rerunObservations(fundaId: string): Promise<Case> {
  const response = await apiFetch(`/api/listings/${fundaId}/observations`, { method: "POST" }, TIMEOUT_MS.model);
  if (!response.ok) throw new Error("observations unavailable");
  return response.json();
}

/** What changed since a Verdict was made; any entry makes it out of date (Achterhaald). */
export type VerdictInput = "case" | "buyer_profile" | "rules" | "model" | "note";

export type WalkAwayBasis = "expected_sale_price" | "comparables" | "asking_price" | "affordability";

/**
 * The Walk-away Maximum is the lower of the betaalruimte and the Expected Sale Price less the
 * Direct nodig renovation cost, plus a premium. Older Verdicts stored their basis (comparables,
 * asking price or the betaalruimte alone) and called the premium `margin`.
 */
export type WalkAwayDerivation = {
  /** Only on older Verdicts; absent means the Expected Sale Price. */
  basis?: WalkAwayBasis;
  /** Absent on Verdicts made before the Renovation Estimate. */
  renovation_direct?: number;
  premium?: number | null;
  /** The premium on older Verdicts. */
  margin?: number | null;
  /** Where an asking price margin comes from; absent on Verdicts made before it was sourced. */
  margin_source?: { house_type: string | null; source: string; period: string } | null;
  basis_maximum: number | null;
  binding: "basis" | "affordability";
  weakly_grounded: boolean;
};

/** One component of the Guide Bid's discount (Prijsstelling, days on the market, price reduction):
 * its values and discount. Older Verdicts carry the words as `label` ("130 dagen") instead. */
export type GuideBidComponent = {
  discount: number;
  label?: string;
  prijsstelling?: Prijsstelling;
  days?: number;
  reduced?: boolean;
  first_asking_price?: number | null;
  asking_price?: number | null;
};

/** The Guide Bid (Richtbod) the Case derived; `breakdown` has one entry per discount component. */
export type GuideBid = {
  value: number;
  discount: number;
  /** The components add up to more than the configured maximum; absent on older Verdicts. */
  discount_capped?: boolean;
  /** False without a price history: the tempo did not count. Absent on Verdicts made before the tempo signal. */
  tempo_known?: boolean;
  breakdown: Record<string, GuideBidComponent>;
  weakly_grounded: boolean;
  capped_by: "asking_price" | "walk_away_maximum" | null;
  band: number;
};

export type BidAdvice = {
  /** Null (with the Walk-away Maximum) when there is no Expected Sale Price: conditions only. */
  opening_bid: number | null;
  walk_away_maximum: number | null;
  conditions: string[];
  affordable_maximum: number;
  /** Absent on Verdicts made before comparables existed. */
  comparables?: {
    coverage: ComparablesCoverage;
    count: number;
    comparables_value: number | null;
    /** Only on older Verdicts whose model proposed the Maximumbod. */
    maximum?: number | null;
  };
  /** How the Walk-away Maximum was derived; absent on Verdicts whose model proposed it. */
  derivation?: WalkAwayDerivation;
  /** Absent on Verdicts made before the Guide Bid; null without one (no Walk-away Maximum, or sold under reservation). */
  guide_bid?: GuideBid | null;
  /** The model's reason when its Openingsbod differs from the Richtbod. */
  guide_bid_deviation_reason?: string | null;
  /** Verkocht onder voorbehoud: conditions only. */
  sold_under_reservation?: boolean;
  asking_price: number | null;
  /** The Expected Sale Price the advice rests on; absent on Verdicts made before it existed. */
  expected_sale_price?: number | null;
  monthly_cost_at_expected_sale_price?: number | null;
  monthly_cost_net_at_expected_sale_price?: number | null;
  /** Older Verdicts: at the asking price, replaced by the Expected Sale Price figures. */
  monthly_cost_at_asking_price?: number | null;
  monthly_cost_at_walk_away_maximum: number | null;
  /** Net of hypotheekrenteaftrek; absent on Verdicts made before net costs existed. */
  monthly_cost_net_at_asking_price?: number | null;
  monthly_cost_net_at_walk_away_maximum?: number | null;
};

/** A Flag a Verdict rests on; `explanation` is null when its rule no longer exists. */
export type CitedFlag = Pick<Flag, "id" | "title" | "class" | "explanation">;

export type ThemeName = "price" | "house" | "condition" | "location";

/** The Verdict's conclusion on one Theme; `flags` are ids from `cited_flags`. */
export type VerdictTheme = {
  theme: ThemeName;
  sign: "pro" | "con" | "unknown";
  decisive: boolean;
  heading: string;
  text: string;
  flags: string[];
};

export type Verdict = {
  id: number;
  version: number;
  created_at: string;
  tier: Tier;
  summary: string;
  /** Prose, only for a deterministic Harde afwijzing and Verdicts from before the Themes. */
  reasoning: string | null;
  /** One per Theme; empty for a deterministic Harde afwijzing, absent on Verdicts from before the Themes. */
  themes?: VerdictTheme[];
  deal_breaker: string | null;
  cited_flags: CitedFlag[];
  bid_advice: BidAdvice | null;
  deterministic: boolean;
  built_from: {
    snapshot_id: number;
    profile_version: number | null;
    flag_rules_version: number;
    rules_year: number;
    /** The rate per loan route the Verdict rests on; Verdicts from before own rates lack it. */
    mortgage_rates?: RouteRates | null;
    source_fetches: Record<string, string>;
    model: string | null;
    /** When the Notitie it read last changed; null without one, absent on Verdicts from before the Notitie. */
    note_updated_at?: string | null;
  };
};

export type VerdictState = {
  /** Newest first. */
  verdicts: Verdict[];
  out_of_date: boolean;
  changed: VerdictInput[];
};

export type VerdictError =
  | { kind: "no_buyer_profile" }
  | { kind: "invalid_verdict"; problems: string[] }
  /** `reason` is the backend's explanation, e.g. no API key or an unknown model. */
  | { kind: "llm_unavailable"; reason?: string }
  | { kind: "unknown" };

/** The household's own free text about one Woning (Notitie), outside the Dossier; the model weighs
 * it for the Oordeel. An empty text is no Notitie. */
export type Note = { text: string; updated_at: string | null };

export async function fetchNote(fundaId: string): Promise<Note> {
  const response = await apiFetch(`/api/listings/${fundaId}/note`);
  if (!response.ok) throw new Error("note unavailable");
  return response.json();
}

/** Replace the Notitie; an empty text clears it. Makes an existing Oordeel Achterhaald. */
export async function saveNote(fundaId: string, text: string): Promise<Note> {
  const response = await apiFetch(`/api/listings/${fundaId}/note`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ text }),
  });
  if (!response.ok) throw new Error("note not saved");
  return response.json();
}

/** The Markdown export of a Woning: Dossier and current Oordeel; the koperprofiel always anonymised. */
export const exportUrl = (fundaId: string, withProfile: boolean) =>
  `/api/listings/${fundaId}/export.md?profile=${withProfile}`;

export async function fetchVerdicts(fundaId: string): Promise<VerdictState> {
  const response = await apiFetch(`/api/listings/${fundaId}/verdict`);
  if (!response.ok) throw new Error("verdict unavailable");
  return response.json();
}

/** Ask for a new Verdict version. Never happens by itself. */
export async function runVerdict(fundaId: string): Promise<Verdict | VerdictError> {
  try {
    const response = await apiFetch(`/api/listings/${fundaId}/verdict`, { method: "POST" }, TIMEOUT_MS.model);
    const payload = await response.json();
    if (response.ok) return payload as Verdict;
    if (payload.code === "invalid_verdict") return { kind: "invalid_verdict", problems: payload.problems };
    if (payload.code === "no_buyer_profile") return { kind: payload.code };
    if (payload.code === "llm_unavailable") return { kind: payload.code, reason: payload.reason };
  } catch {
    // fall through to unknown
  }
  return { kind: "unknown" };
}

export function isVerdictError(result: Verdict | VerdictError): result is VerdictError {
  return "kind" in result;
}

export type OutOfDateVerdicts = {
  count: number;
  verdicts: { funda_id: string; verdict_id: number; tier: Tier; changed: VerdictInput[] }[];
};

/** Listings whose newest Verdict is Achterhaald, e.g. for "Dit verandert N oordelen" after a profile save. */
export async function fetchOutOfDateVerdicts(): Promise<OutOfDateVerdicts> {
  const response = await apiFetch("/api/verdicts/out-of-date");
  if (!response.ok) throw new Error("out-of-date verdicts unavailable");
  return response.json();
}
