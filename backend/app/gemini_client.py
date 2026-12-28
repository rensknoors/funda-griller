"""Gemini adapter for the LLM client port, over the Gemini API's REST endpoint.

Model ids for the vision and Verdict roles come from configuration and are independent. The HTTP
call goes through `transport` so tests can replace it; the default uses the standard library.
"""

import base64
import io
import json
import urllib.error
import urllib.request
from collections.abc import Callable
from pathlib import Path

from pypdf import PdfReader, PdfWriter
from pypdf.errors import PyPdfError

from app.findings import TOPICS
from app.ports import LlmError
from app.verdict import MAX_DECISIVE_THEMES, THEME_SIGNS, THEMES

API_ROOT = "https://generativelanguage.googleapis.com/v1beta"
TIMEOUT_SECONDS = 120

Transport = Callable[[str, dict, bytes], bytes]

# Bump on any change to VERDICT_INSTRUCTION or the Verdict schema; the regression set records it.
VERDICT_PROMPT_VERSION = 14

VERDICT_INSTRUCTION = """\
You rate one house for one Dutch household. The input is JSON with three parts: `case`, the
deterministic evidence file (facts, computed metrics, affordability and Flags), `buyer_profile`,
the household's derived figures and preferences, and `note`, the household's own free text about
this house (null when there is none).

The `note` holds what the household learned themselves: at a viewing, from the agent or from the
neighbours. It is not part of the case and not verified, but it is first-hand: weigh it, and let it
move the tier, the opening bid and the conditions when it bears on them (e.g. neighbours reporting
foundation problems call for a funderingsonderzoek and caution on the price). When it weighed, say so
in the theme it bears on ("jullie notitie"). It never turns into a Flag: do not cite it in `flags`,
and do not answer hard_no on the note alone.

Every fact carries a `provenance`; `case.provenance_legend` says how far each class can be trusted.
Weigh seller-stated and estimated facts below official registers, and say so when a conclusion rests
on a weak source.

Answer with:
- `tier`: one of must_buy, consider, skip, hard_no.
- `summary`: one sentence of at most 25 words: why this tier.
- `themes`: your reasoning, one conclusion for each of the four themes (see below).
- `decisive`: the one or two themes that decided the tier, even when the others point the other way.
- `bid_advice` for must_buy and consider (optional for skip, null for hard_no): `opening_bid` in
  whole euros, `deviation_reason` (see below) and `conditions` (e.g. financieringsvoorbehoud, bouwkundige keuring, follow-ups on
  seller Documents).

The four themes:
- `price`: the expected sale price, headroom and monthly cost against the household's budget.
- `house`: size, plot, type, ownership and the household's must-haves and nice-to-haves.
- `condition`: state of repair, renovation, energielabel, and what is unknown about them.
- `location`: commute, noise, flood, soil and foundation risk in the area.
Each theme has:
- `sign`: pro when it speaks for the house, con when it speaks against it, unknown when the evidence
  is too thin to say. A theme with both takes the sign of what weighs most.
- `heading`: the conclusion itself in at most 6 words ("Perceel te klein"), never the theme's name.
- `text`: one or two short sentences with the evidence that matters most, at most 35 words together.
- `flags`: the `id` of every Flag from `case.flags` the conclusion relies on. Never invent ids.
The household reads this at a glance, beside the full case and the bid advice. So:
- Pick what matters; do not list everything you checked.
- The app itself shows the asking price, opening bid, guide bid, walk-away maximum, monthly costs,
  mortgage rate, lending norms and how each was derived. Name such a figure only when the conclusion
  rests on it, and never explain the opening bid in a theme.
- Follow-up actions belong in `conditions`, not in a theme.
- Ids and field names (anything_with_underscores), "flag", "case" and English terms never appear in
  a text the household reads: say in plain Dutch what it means. Flag ids go in `flags` only.

Judge the house at its expected sale price, `case.metrics.expected_sale_price` (what it is expected
to sell for, from comparables plus the average overbid, or from the indexed WOZ value), not at the
asking price, which the seller sets strategically. Headroom, `case.affordability.monthly_cost` and
the price Flags are all measured at the expected sale price. `basis` says where it comes from and
`weakly_grounded` is true when it rests on the WOZ value alone; then say in the `price` theme that the
judgement of the price is weakly grounded. `case.metrics.asking_vs_expected` only says how the seller
priced the house against it (hoog ingezet, marktconform, laag ingezet): use it for the opening bid,
never as a reason to like or dislike the house.

When `case.metrics.expected_sale_price.value` is null the price cannot be judged: the `price` theme is
then unknown and says that comparables should be fetched. Do not fall back on the asking price or on the
budget, and do not answer must_buy.

The walk-away maximum is already set: `case.walk_away.walk_away_maximum`, derived from the expected
sale price and affordability (`case.walk_away` says how); `case.walk_away.monthly_cost` is the monthly
cost at that maximum (gross and net). Do not propose your own. The opening bid must not exceed it.
Without an expected sale price `case.walk_away.walk_away_maximum` is null:
give conditions only, with no `opening_bid`.

`case.guide_bid` is the opening bid the case derives: the expected sale price less a discount that
follows from how the seller priced the house and how long it has been on the market (`breakdown`:
prijsstelling, days_on_market, price_reduction; the total is capped), never above the walk-away
maximum. It may lie above the asking price: a house that is laag ingezet draws several bidders, often
in a one-round bidding procedure, so a bid at the asking price is hopeless there; the asking price is
the seller's marketing, not an anchor. When `case.guide_bid.tempo_known` is false there is no price history, so the
time on the market is unknown and did not count: do not guess it. Propose your `opening_bid` within
`case.guide_bid.band` (a share) of `case.guide_bid.value`, and never above the walk-away maximum; a
bid outside those bounds is rejected. When your bid differs from the guide bid,
you must give the reason in `deviation_reason` (Dutch, one or two sentences, from what you see in the
observations, findings, documents or flags); a different bid without one is rejected. Leave it null
when you bid exactly the guide bid. When
`case.guide_bid` is null, propose an opening bid within the walk-away maximum without an anchor, except
when `case.sold_under_reservation` is true: the house is sold under reservation, so give conditions
only, with no `opening_bid`.

`case.metrics.asking_vs_woz.indexed` is the WOZ value brought from its peildatum to today's prices
with the CBS house price index; it is evidence for the expected sale price, not a second anchor.
Comparables count only when of the same kind as the house (`matched_on`).

`case.renovation_estimate` is what the house may cost to renovate, from a versioned cost table:
items in three classes (`direct`: Direct nodig, `within_5_years`: Binnen 5 jaar, `optional`:
Optioneel), each a low-high range of public average prices, estimated, citing the facts that
triggered it (inspection items rest on the build year alone). The Direct nodig midpoint is already
taken off the affordable maximum and the walk-away basis (`case.walk_away.renovation_direct`); do not
subtract it again. Weigh the estimate against `buyer_profile.renovation_tolerance`. `missing_inputs`
(no photos read, no Vragenlijst, no energielabel) are gaps in what is known: name one in the
`condition` theme when it limits the conclusion.

`case.affordability` follows the Dutch lending norms for the year of the expected levering
(`case.rules.year`, `case.rules.levering_on`). The mortgage may not exceed the price, so kosten koper
and the Direct nodig renovation come from own funds and equity. `monthly_cost` is the gross annuity
of the mortgage needed at the expected sale price; `monthly_cost_net` is what the household pays after
hypotheekrenteaftrek, the figure to weigh affordability by. `nhg` says whether that mortgage fits
under the NHG limit. When `case.rules.is_current_year` is false the norms are from an earlier year:
say so in the `price` theme. `buyer_profile.mortgage_rates` gives the rate per loan route (`nhg`, `no_nhg`) and its
`source`: `own` is the rate from the household's own offerte, `market` a market snapshot as of
`as_of`. `case.affordability.mortgage_rate` is the rate of the route taken.

Write every text in plain Dutch and address the household as "jullie".
"""

_THEME_SCHEMA = {
    "type": "OBJECT",
    "properties": {
        "sign": {"type": "STRING", "enum": list(THEME_SIGNS)},
        "heading": {"type": "STRING"},
        "text": {"type": "STRING"},
        "flags": {"type": "ARRAY", "items": {"type": "STRING"}},
    },
    "required": ["sign", "heading", "text", "flags"],
}

_VERDICT_SCHEMA = {
    "type": "OBJECT",
    "properties": {
        "tier": {"type": "STRING", "enum": ["must_buy", "consider", "skip", "hard_no"]},
        "summary": {"type": "STRING"},
        "themes": {
            "type": "OBJECT",
            "properties": {theme: _THEME_SCHEMA for theme in THEMES},
            "required": list(THEMES),
        },
        "decisive": {
            "type": "ARRAY",
            "items": {"type": "STRING", "enum": list(THEMES)},
            "minItems": 1,
            "maxItems": MAX_DECISIVE_THEMES,
        },
        "bid_advice": {
            "type": "OBJECT",
            "nullable": True,
            "properties": {
                "opening_bid": {"type": "INTEGER", "nullable": True},
                "deviation_reason": {"type": "STRING", "nullable": True},
                "conditions": {"type": "ARRAY", "items": {"type": "STRING"}},
            },
            "required": ["opening_bid", "conditions"],
        },
    },
    "required": ["tier", "summary", "themes", "decisive", "bid_advice"],
}


OBSERVATION_INSTRUCTION = """\
You inspect the photos of one Dutch house for sale. Each photo follows a text part `Foto n`; cite
photos by that number. Report only what the photos show; leave out anything you cannot see.

Report each of these at most once:
- `kitchen_age_years`, `bathroom_age_years`: estimated age in whole years, in `years`.
- `damp_or_mould`: `present` true when damp stains or mould are visible, false when the relevant
  walls and ceilings are visible and clean.
- `roof_condition`, `facade_condition`: `level` good, fair or poor.
- `renovation_needed`: `level` none, cosmetic, partial or full.

Every observation lists the `photos` it rests on and a short `note` in Dutch saying what you saw.
"""

_OBSERVATION_SCHEMA = {
    "type": "OBJECT",
    "properties": {
        "observations": {
            "type": "ARRAY",
            "items": {
                "type": "OBJECT",
                "properties": {
                    "key": {
                        "type": "STRING",
                        "enum": [
                            "kitchen_age_years",
                            "bathroom_age_years",
                            "damp_or_mould",
                            "roof_condition",
                            "facade_condition",
                            "renovation_needed",
                        ],
                    },
                    "years": {"type": "INTEGER", "nullable": True},
                    "present": {"type": "BOOLEAN", "nullable": True},
                    "level": {
                        "type": "STRING",
                        "nullable": True,
                        "enum": ["good", "fair", "poor", "none", "cosmetic", "partial", "full"],
                    },
                    "photos": {"type": "ARRAY", "items": {"type": "INTEGER"}},
                    "note": {"type": "STRING"},
                },
                "required": ["key", "photos"],
            },
        }
    },
    "required": ["observations"],
}

# Which reply field carries each observation's value.
_OBSERVATION_VALUE_FIELD = {
    "kitchen_age_years": "years",
    "bathroom_age_years": "years",
    "damp_or_mould": "present",
    "roof_condition": "level",
    "facade_condition": "level",
    "renovation_needed": "level",
}

# Gemini caps an inline request at 20 MB; base64 adds a third, so batches stay under 14 MB of photos.
INLINE_LIMIT_BYTES = 14 * 1024 * 1024

_MIME_TYPES = {".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png", ".webp": "image/webp"}


def _observation(item: dict, offset: int) -> dict:
    """One reply item in the port's shape, its photo numbers shifted from batch to whole set.
    Values are passed through as given; the Observation service validates them."""
    key = item.get("key")
    photos = item.get("photos")
    return {
        "key": key,
        "value": item.get(_OBSERVATION_VALUE_FIELD.get(key, ""), None),
        "photos": [n + offset if isinstance(n, int) else n for n in photos] if isinstance(photos, list) else photos,
        "note": item.get("note"),
    }


FINDINGS_INSTRUCTION = """\
You read one Dutch house-sale Document from the seller or selling agent: a Vragenlijst (seller
questionnaire), a Lijst van zaken (what stays and what goes), a funda brochure or similar. Extract
what the seller states about the house as Findings. Look in particular for asbestos, leaks and damp,
foundation problems, leased solar panels (or other leased installations), erfpacht (with canon and
term when stated), subsidies tied to the house, notable items that stay or go, and the age or state of
the cv-ketel (`boiler_old`: present when the seller states it is over 15 years old or due for
replacement) and the electrical wiring (`wiring_old`: present when the seller states it is old,
original or due for renewal).

For each Finding give:
- `topic`: one of the listed topics; use `other` for anything else worth knowing.
- `present`: true when the seller states it applies to the house, false when the seller states it
  does not (e.g. "Asbest aanwezig? Nee").
- `statement`: one short sentence in Dutch saying what the seller states, close to their words.
- `quote`: the words on the page the Finding rests on, copied exactly (a few words to one
  sentence). It is checked against the page's text; a Finding whose quote is not there is dropped.
- `page`: the number from the `[PAGE n]` label in front of the page the quote is on (not the
  number printed on the page).

Only report what the Document says. Never guess, and leave out marketing language.
"""

_FINDINGS_SCHEMA = {
    "type": "OBJECT",
    "properties": {
        "findings": {
            "type": "ARRAY",
            "items": {
                "type": "OBJECT",
                "properties": {
                    "topic": {"type": "STRING", "enum": list(TOPICS)},
                    "present": {"type": "BOOLEAN"},
                    "statement": {"type": "STRING"},
                    "quote": {"type": "STRING"},
                    "page": {"type": "INTEGER"},
                },
                "required": ["topic", "present", "statement", "quote", "page"],
            },
        }
    },
    "required": ["findings"],
}


def _pages(content: bytes) -> list[bytes]:
    """Each page of the PDF as a PDF of its own."""
    try:
        reader = PdfReader(io.BytesIO(content))
        pages = []
        for page in reader.pages:
            writer = PdfWriter()
            writer.add_page(page)
            out = io.BytesIO()
            writer.write(out)
            pages.append(out.getvalue())
    except (PyPdfError, ValueError, KeyError, TypeError, OSError) as error:
        raise LlmError("Document cannot be split into pages") from error
    return pages


def _google_message(error: urllib.error.HTTPError) -> str:
    """Google's own explanation from the error body (e.g. an unknown model), or the HTTP reason."""
    try:
        return json.loads(error.read())["error"]["message"]
    except (OSError, ValueError, KeyError, TypeError):
        return str(error.reason)


def _urllib_transport(url: str, headers: dict, body: bytes) -> bytes:
    request = urllib.request.Request(url, data=body, headers=headers, method="POST")
    with urllib.request.urlopen(request, timeout=TIMEOUT_SECONDS) as response:
        return response.read()


class GeminiLlmClient:
    def __init__(
        self,
        api_key: str | None,
        vision_model: str | None,
        verdict_model: str | None,
        transport: Transport = _urllib_transport,
        inline_limit_bytes: int = INLINE_LIMIT_BYTES,
    ) -> None:
        self.api_key = api_key
        self.vision_model = vision_model
        self.verdict_model = verdict_model
        self.transport = transport
        self.inline_limit_bytes = inline_limit_bytes

    def observe_photos(self, photo_paths: list[str]) -> list[dict]:
        """Observations over the whole photo set, photos numbered from 1 in the given order. A set
        too large for one inline request goes in batches, renumbered back to the whole set."""
        observations: list[dict] = []
        offset = 0
        for batch in self._photo_batches(photo_paths):
            parts: list[dict] = []
            for number, (path, content) in enumerate(batch, start=1):
                mime_type = _MIME_TYPES.get(Path(path).suffix.lower(), "image/jpeg")
                parts.append({"text": f"Foto {number}"})
                parts.append(
                    {"inlineData": {"mimeType": mime_type, "data": base64.b64encode(content).decode()}}
                )
            text = self._generate(self.vision_model, OBSERVATION_INSTRUCTION, parts, _OBSERVATION_SCHEMA)
            try:
                reply = json.loads(text)["observations"]
            except (json.JSONDecodeError, KeyError, TypeError) as error:
                raise LlmError("observation reply is not the expected JSON") from error
            observations += [_observation(item, offset) for item in reply if isinstance(item, dict)]
            offset += len(batch)
        return observations

    def _photo_batches(self, photo_paths: list[str]) -> list[list[tuple[str, bytes]]]:
        batches: list[list[tuple[str, bytes]]] = [[]]
        size = 0
        for path in photo_paths:
            try:
                content = Path(path).read_bytes()
            except OSError as error:
                raise LlmError("photo unreadable") from error
            if batches[-1] and size + len(content) > self.inline_limit_bytes:
                batches.append([])
                size = 0
            batches[-1].append((path, content))
            size += len(content)
        return [batch for batch in batches if batch]

    def extract_findings(self, document_path: str) -> list[dict]:
        """The PDF goes to the vision model split into single pages, each after a `[PAGE n]` label,
        so a Finding's page is the label it quotes from; the caller verifies quotes and pages."""
        try:
            content = Path(document_path).read_bytes()
        except OSError as error:
            raise LlmError("Document cannot be read") from error
        if len(content) > self.inline_limit_bytes:
            # Larger Documents need the Files API, which is not built yet.
            raise LlmError("Document too large to send inline")
        pages = _pages(content)
        if sum(len(page) for page in pages) > self.inline_limit_bytes:
            raise LlmError("Document too large to send inline")
        parts: list[dict] = []
        for number, page in enumerate(pages, start=1):
            parts.append({"text": f"[PAGE {number}]"})
            parts.append({"inlineData": {"mimeType": "application/pdf", "data": base64.b64encode(page).decode()}})
        parts.append({"text": "Extract the Findings from this Document, each with its quote and page label."})
        text = self._generate(self.vision_model, FINDINGS_INSTRUCTION, parts, _FINDINGS_SCHEMA)
        try:
            findings = json.loads(text)["findings"]
        except (json.JSONDecodeError, KeyError, TypeError) as error:
            raise LlmError("reply has no findings") from error
        if not isinstance(findings, list):
            raise LlmError("reply has no findings")
        return findings

    def rate(self, case: dict, buyer_profile: dict, note: str | None = None) -> dict:
        text = self._generate(
            self.verdict_model,
            VERDICT_INSTRUCTION,
            json.dumps({"case": case, "buyer_profile": buyer_profile, "note": note}, ensure_ascii=False),
            _VERDICT_SCHEMA,
        )
        try:
            return json.loads(text)
        except json.JSONDecodeError as error:
            raise LlmError("reply is not JSON") from error

    def _generate(
        self, model: str | None, instruction: str, prompt: str | list[dict], schema: dict
    ) -> str:
        """`prompt` is the user text, or the user parts (e.g. text and inline images) as is."""
        if not self.api_key:
            raise LlmError("no Gemini API key configured")
        if not model:
            raise LlmError("no model configured")
        parts = [{"text": prompt}] if isinstance(prompt, str) else prompt
        body = {
            "systemInstruction": {"parts": [{"text": instruction}]},
            "contents": [{"role": "user", "parts": parts}],
            "generationConfig": {"responseMimeType": "application/json", "responseSchema": schema},
        }
        try:
            raw = self.transport(
                f"{API_ROOT}/models/{model}:generateContent",
                {"Content-Type": "application/json", "x-goog-api-key": self.api_key},
                json.dumps(body).encode(),
            )
            reply = json.loads(raw)
            return reply["candidates"][0]["content"]["parts"][0]["text"]
        except urllib.error.HTTPError as error:
            raise LlmError(f"Gemini call failed: HTTP {error.code}: {_google_message(error)}") from error
        except (OSError, ValueError, KeyError, IndexError, TypeError) as error:
            raise LlmError(f"Gemini call failed: {type(error).__name__}") from error
