import re

import pytest
from fastapi.testclient import TestClient

from app import store
from app.main import create_app
from app.ports import LlmError, Ports, PricePoint, SourceFact

from tests.fakes import reasoned
from tests.flag_rules import FLAG_RULES_VERSION
from tests.listing_fixtures import LIVE_URL, live_listing
from tests.profile_fixtures import typical_profile

pytestmark = pytest.mark.usefixtures("price_at_asking")

VERDICT = "/api/listings/80907644/verdict"

# The typical household can pay at most 650_351 for the live Listing (asking 595_000, headroom 55_351).
AFFORDABLE_MAXIMUM = 650_351
# Without comparables the Expected Sale Price is the WOZ value (the asking price in the shared
# fixture) and the Walk-away Maximum that plus 5%.
WALK_AWAY_MAXIMUM = 624_750


def model_says(tier="consider", **overrides):
    return {
        "tier": tier,
        "summary": "Degelijke woning, prijs aan de hoge kant.",
        **reasoned("De vraagprijs ligt ruim boven de WOZ."),
        "bid_advice": {
            "opening_bid": 585_000,
            "deviation_reason": "Ruimte om te onderhandelen.",
            "conditions": ["Financieringsvoorbehoud", "Bouwkundige keuring"],
        },
        **overrides,
    }


def prepare(client, listing_provider, profile=None, **listing_overrides):
    listing_provider.listings[LIVE_URL] = live_listing(**listing_overrides)
    client.post("/api/listings", json={"url": LIVE_URL})
    client.put("/api/buyer-profile", json=profile or typical_profile())


def with_theme(theme, **changes):
    """A model answer with one Theme changed."""
    answer = model_says()
    return answer | {"themes": answer["themes"] | {theme: answer["themes"][theme] | changes}}


def without_theme(theme):
    answer = model_says()
    return answer | {"themes": {name: value for name, value in answer["themes"].items() if name != theme}}


def test_a_verdict_carries_a_tier_reasoning_and_bid_advice(client, listing_provider, llm_client):
    prepare(client, listing_provider)
    llm_client.verdict = model_says("must_buy")

    created = client.post(VERDICT)

    assert created.status_code == 201
    verdict = created.json()
    assert verdict["tier"] == "must_buy"
    assert verdict["reasoning"] is None
    assert [theme["theme"] for theme in verdict["themes"]] == ["price", "house", "condition", "location"]
    assert verdict["themes"][0] == {
        "theme": "price",
        "sign": "con",
        "decisive": True,
        "heading": "Prijs weegt mee",
        "text": "De vraagprijs ligt ruim boven de WOZ.",
        "flags": [],
    }
    assert [theme["decisive"] for theme in verdict["themes"]] == [True, False, False, False]
    assert verdict["bid_advice"]["opening_bid"] == 585_000
    assert verdict["bid_advice"]["walk_away_maximum"] == WALK_AWAY_MAXIMUM
    assert verdict["bid_advice"]["affordable_maximum"] == AFFORDABLE_MAXIMUM
    assert verdict["bid_advice"]["conditions"] == ["Financieringsvoorbehoud", "Bouwkundige keuring"]
    assert verdict["deterministic"] is False
    assert client.get(VERDICT).json()["verdicts"] == [verdict]


@pytest.mark.parametrize(
    ("answer", "problem"),
    [
        (model_says("Consider"), "tier_invalid"),
        (model_says("maybe"), "tier_invalid"),
        (model_says(themes=None), "themes_missing"),
        (without_theme("condition"), "theme_missing:condition"),
        (with_theme("house", heading=" "), "theme_invalid:house"),
        (with_theme("house", sign="risk"), "theme_invalid:house"),
        (model_says(decisive=[]), "decisive_invalid"),
        (model_says(decisive=["garden"]), "decisive_invalid"),
        (model_says(decisive=["price", "house", "location"]), "decisive_invalid"),
        (model_says(bid_advice=None), "bid_advice_missing"),
        (with_theme("location", flags=["made_up_flag"]), "unknown_flag_cited"),
        (
            model_says(bid_advice={"opening_bid": WALK_AWAY_MAXIMUM + 1, "conditions": []}),
            "opening_bid_above_walk_away_maximum",
        ),
        (
            model_says(bid_advice={"opening_bid": "veel", "conditions": []}),
            "bid_advice_invalid",
        ),
        ("not json at all", "not_an_object"),
    ],
)
def test_an_invalid_model_answer_is_rejected_and_reported(
    client, listing_provider, llm_client, answer, problem
):
    prepare(client, listing_provider)
    llm_client.verdict = answer

    response = client.post(VERDICT)

    assert response.status_code == 502
    assert response.json()["code"] == "invalid_verdict"
    assert problem in response.json()["problems"]
    assert client.get(VERDICT).json()["verdicts"] == []


def test_an_opening_bid_at_the_walk_away_maximum_is_rejected_for_the_band(client, listing_provider, llm_client):
    prepare(client, listing_provider)
    llm_client.verdict = model_says(
        bid_advice={"opening_bid": WALK_AWAY_MAXIMUM, "conditions": [], "deviation_reason": "Gewilde straat."}
    )

    # The walk-away maximum (624.750) lies outside the Guide Bid band, not above itself.
    assert client.post(VERDICT).json()["problems"] == ["opening_bid_outside_guide_bid_band"]


def test_a_skip_needs_no_bid_advice(client, listing_provider, llm_client):
    prepare(client, listing_provider)
    llm_client.verdict = model_says("skip", bid_advice=None)

    verdict = client.post(VERDICT).json()

    assert verdict["tier"] == "skip"
    assert verdict["bid_advice"] is None


def test_a_deal_breaker_hard_no_never_calls_the_llm(client, listing_provider, llm_client):
    profile = typical_profile() | {"deal_breakers": ["Geen erfpacht"]}
    prepare(client, listing_provider, profile, description="Appartement op erfpacht.")

    verdict = client.post(VERDICT).json()

    assert llm_client.rate_calls == []
    assert verdict["tier"] == "hard_no"
    assert verdict["deterministic"] is True
    assert verdict["deal_breaker"] == "Geen erfpacht"
    assert verdict["bid_advice"] is None
    assert verdict["built_from"]["model"] is None
    assert [flag["id"] for flag in verdict["cited_flags"]] == ["deal_breaker_mentioned:Geen erfpacht"]


@pytest.fixture
def client_without_llm(settings, listing_provider, clock):
    """The app as run without a Gemini key: no LLM client at all."""
    with TestClient(create_app(settings, Ports(listing_provider=listing_provider), clock)) as test_client:
        yield test_client


def test_a_deal_breaker_hard_no_is_recorded_without_an_llm_configured(client_without_llm, listing_provider):
    profile = typical_profile() | {"deal_breakers": ["Geen erfpacht"]}
    prepare(client_without_llm, listing_provider, profile, description="Appartement op erfpacht.")

    response = client_without_llm.post(VERDICT)

    assert response.status_code == 201, response.text
    assert response.json()["tier"] == "hard_no"
    assert client_without_llm.get(VERDICT).json()["verdicts"] == [response.json()]


def test_without_an_llm_a_verdict_that_needs_the_model_is_unavailable(client_without_llm, listing_provider):
    prepare(client_without_llm, listing_provider)

    response = client_without_llm.post(VERDICT)

    assert response.status_code == 503
    assert response.json() == {"code": "llm_unavailable"}


def test_the_model_sees_the_case_and_reduced_profile_but_no_raw_finances_or_address(
    client, listing_provider, llm_client
):
    profile = typical_profile()
    profile["gross_annual_income"] = 87_654
    profile["assets"] = {"savings": 43_210, "investments": 12_345}
    profile["current_home"]["address"] = "Geheimstraat 9, Utrecht"
    profile["commute_destinations"] = [
        {"label": "Werk", "address": "Kantoorlaan 1, Eindhoven", "max_minutes": 40}
    ]
    profile["must_haves"] = ["Tuin"]
    prepare(client, listing_provider, profile)

    client.post(VERDICT)

    [(case, buyer_profile)] = llm_client.rate_calls
    sent = repr((case, buyer_profile))
    for private in ("87654", "43210", "12345", "Geheimstraat", "Kantoorlaan"):
        assert private not in sent
    assert case["funda_id"] == "80907644"
    assert case["affordability"]["affordable_maximum"] > 0
    assert buyer_profile["must_haves"] == ["Tuin"]
    assert buyer_profile["commute_destinations"] == [{"label": "Werk", "max_minutes": 40}]


def test_the_model_is_told_each_facts_provenance(client, listing_provider, source_clients, llm_client):
    source_clients["energielabel"].facts = [SourceFact("energy_label", "A", "2021-06-14")]
    source_clients["woz"].facts = [SourceFact("woz_value", 500_000, "2025-01-01")]
    prepare(client, listing_provider)

    client.post(VERDICT)

    [(case, _)] = llm_client.rate_calls
    legend = case["provenance_legend"]
    for fact in case["facts"]:
        if fact["provenance"] == "source":
            assert f"source:{fact['trust']}" in legend
        else:
            assert fact["provenance"] in legend
    trust = {fact["source"]: fact["trust"] for fact in case["facts"] if fact["provenance"] == "source"}
    assert trust == {"energielabel": "official", "woz": "third_party"}
    assert {"listing", "observation", "finding"} <= set(legend)


def test_cited_flags_are_named_and_bid_advice_shows_monthly_costs(client, listing_provider, llm_client):
    profile = typical_profile() | {"must_haves": ["Tuin"]}
    prepare(client, listing_provider, profile)
    # Cited in two Themes, listed once.
    cited = ["must_have_missing:Tuin"]
    llm_client.verdict = with_theme("price", flags=cited) | {}
    llm_client.verdict["themes"]["house"] = llm_client.verdict["themes"]["house"] | {"flags": cited}

    verdict = client.post(VERDICT).json()

    [flag] = verdict["cited_flags"]
    assert flag.pop("explanation").startswith("Dit staat als must-have in je koperprofiel")
    assert flag == {"id": "must_have_missing:Tuin", "title": "Must-have ontbreekt: Tuin", "class": "con"}
    assert [theme["flags"] for theme in verdict["themes"]] == [cited, cited, [], []]
    advice = verdict["bid_advice"]
    assert advice["asking_price"] == 595_000
    assert advice["monthly_cost_at_expected_sale_price"] == 1_935
    assert advice["monthly_cost_net_at_expected_sale_price"] == 1_461
    assert advice["monthly_cost_at_walk_away_maximum"] > advice["monthly_cost_at_expected_sale_price"]
    assert advice["monthly_cost_net_at_walk_away_maximum"] < advice["monthly_cost_at_walk_away_maximum"]


def test_a_verdict_is_versioned_against_case_profile_and_model(client, listing_provider, settings, llm_client):
    prepare(client, listing_provider)
    snapshot_id = client.get("/api/listings/80907644/case").json()["built_from"]["snapshot_id"]
    llm_client.verdict = model_says()

    first = client.post(VERDICT).json()
    second = client.post(VERDICT).json()

    assert first["built_from"]["snapshot_id"] == snapshot_id
    assert first["built_from"]["profile_version"] == 1
    assert first["built_from"]["flag_rules_version"] == FLAG_RULES_VERSION
    assert first["built_from"]["model"] == settings.verdict_model
    assert (first["version"], second["version"]) == (1, 2)
    state = client.get(VERDICT).json()
    assert [v["version"] for v in state["verdicts"]] == [2, 1]
    assert state["out_of_date"] is False


def test_the_verdict_model_comes_from_configuration(client, listing_provider, settings, llm_client):
    settings.verdict_model = "verdict-model-x"
    settings.vision_model = "vision-model-y"
    prepare(client, listing_provider)
    llm_client.verdict = model_says()

    verdict = client.post(VERDICT).json()

    assert verdict["built_from"]["model"] == "verdict-model-x"
    settings.verdict_model = "verdict-model-z"
    assert client.get(VERDICT).json()["changed"] == ["model"]


def test_editing_the_buyer_profile_marks_verdicts_out_of_date_until_rerun(
    client, listing_provider, llm_client
):
    prepare(client, listing_provider)
    llm_client.verdict = model_says()
    client.post(VERDICT)
    assert client.get("/api/verdicts/out-of-date").json() == {"count": 0, "verdicts": []}

    client.put("/api/buyer-profile", json=typical_profile() | {"renovation_tolerance": 1})

    state = client.get(VERDICT).json()
    assert state["out_of_date"] is True
    assert state["changed"] == ["buyer_profile"]
    stale = client.get("/api/verdicts/out-of-date").json()
    assert stale["count"] == 1
    assert stale["verdicts"][0]["funda_id"] == "80907644"
    assert stale["verdicts"][0]["changed"] == ["buyer_profile"]

    rerun = client.post(VERDICT).json()

    assert rerun["built_from"]["profile_version"] == 2
    assert client.get(VERDICT).json()["out_of_date"] is False
    assert client.get("/api/verdicts/out-of-date").json()["count"] == 0


def test_saving_a_changed_own_rate_marks_the_verdict_out_of_date(client, listing_provider, llm_client):
    prepare(client, listing_provider, typical_profile() | {"offered_rate_nhg": 0.042})
    llm_client.verdict = model_says()
    client.post(VERDICT)

    client.put("/api/buyer-profile", json=typical_profile() | {"offered_rate_nhg": 0.039})

    state = client.get(VERDICT).json()
    assert state["out_of_date"] is True
    assert state["changed"] == ["buyer_profile"]


def test_the_model_sees_the_rate_per_route_and_where_it_came_from(client, listing_provider, llm_client):
    prepare(client, listing_provider, typical_profile() | {"offered_rate_no_nhg": 0.0455})
    llm_client.verdict = model_says()

    verdict = client.post(VERDICT).json()

    rates = {
        "nhg": {"rate": 0.044, "source": "market", "as_of": "2026-11-02"},
        "no_nhg": {"rate": 0.0455, "source": "own", "as_of": None},
    }
    [(_, buyer_profile)] = llm_client.rate_calls
    assert buyer_profile["mortgage_rates"] == rates
    # Recorded with the Verdict as the Case carries them, so its Hoe berekend names the rates it rests on.
    recorded = verdict["built_from"]["mortgage_rates"]
    assert {route: {key: rate[key] for key in ("rate", "source", "as_of")} for route, rate in recorded.items()} == rates
    assert recorded == client.get("/api/listings/80907644/case").json()["rules"]["rates"]


def test_the_model_never_sees_the_household_debts(client, listing_provider, llm_client):
    debts = [{"kind": "study_loan", "debt": 30_000, "interest_rate": 0.0257, "stelsel": "SF35"}]
    prepare(client, listing_provider, typical_profile() | {"debts": debts})
    llm_client.verdict = model_says()

    client.post(VERDICT)

    [(case, buyer_profile)] = llm_client.rate_calls
    assert "debts" not in case["affordability"]
    assert "debts" not in buyer_profile
    assert "study_loan" not in repr((case, buyer_profile))
    # The Dossier still shows them.
    assert client.get("/api/listings/80907644/case").json()["affordability"]["debts"][0]["kind"] == "study_loan"


def test_refetching_a_source_marks_the_verdict_out_of_date(
    client, listing_provider, source_clients, clock, llm_client
):
    prepare(client, listing_provider)
    llm_client.verdict = model_says()
    client.post(VERDICT)

    clock.advance(days=3)
    client.post("/api/listings/80907644/sources/woz/refetch")

    assert client.get(VERDICT).json()["changed"] == ["case"]


def test_a_failing_model_keeps_the_last_valid_verdict(client, listing_provider, llm_client):
    prepare(client, listing_provider)
    llm_client.verdict = model_says()
    kept = client.post(VERDICT).json()
    llm_client.verdict = LlmError("quota exceeded")

    response = client.post(VERDICT)

    assert response.status_code == 502
    assert response.json() == {"code": "llm_unavailable", "reason": "quota exceeded"}
    assert client.get(VERDICT).json()["verdicts"] == [kept]


def test_a_verdict_needs_a_buyer_profile(client, listing_provider, llm_client):
    listing_provider.listings[LIVE_URL] = live_listing()
    client.post("/api/listings", json={"url": LIVE_URL})

    response = client.post(VERDICT)

    assert response.status_code == 409
    assert response.json() == {"code": "no_buyer_profile"}
    assert llm_client.rate_calls == []


def test_an_unknown_listing_has_no_verdict(client):
    assert client.get("/api/listings/1/verdict").status_code == 404
    assert client.post("/api/listings/1/verdict").status_code == 404


def test_a_manually_entered_listing_gets_a_verdict(client, llm_client):
    client.post(
        "/api/listings/manual",
        data={"url": LIVE_URL, "raw_status": "Beschikbaar", "address": "Buchterweg 15", "asking_price": "595000"},
    )
    client.put("/api/buyer-profile", json=typical_profile())
    llm_client.verdict = model_says()

    verdict = client.post(VERDICT).json()

    assert verdict["tier"] == "consider"
    [(case, _)] = llm_client.rate_calls
    assert {fact["key"]: fact["value"] for fact in case["facts"]}["asking_price"] == 595_000
    assert verdict["bid_advice"]["affordable_maximum"] == case["affordability"]["affordable_maximum"]


def test_the_comparison_row_shows_the_latest_verdict_tier(client, listing_provider, llm_client):
    prepare(client, listing_provider)
    assert client.get("/api/listings").json()[0]["comparison"]["tier"] is None

    llm_client.verdict = model_says("consider")
    client.post(VERDICT)
    llm_client.verdict = model_says("must_buy")
    client.post(VERDICT)

    assert client.get("/api/listings").json()[0]["comparison"]["tier"] == "must_buy"


def test_a_case_hard_no_overrides_an_earlier_verdict_tier_in_the_comparison_row(
    client, listing_provider, llm_client
):
    prepare(client, listing_provider, description="Appartement op erfpacht.")
    llm_client.verdict = model_says("must_buy")
    client.post(VERDICT)

    client.put("/api/buyer-profile", json=typical_profile() | {"deal_breakers": ["Geen erfpacht"]})

    row = client.get("/api/listings").json()[0]["comparison"]
    assert (row["tier"], row["hard_no_reason"]) == ("hard_no", "Geen erfpacht")


def test_a_new_affordability_rule_table_marks_the_verdict_out_of_date(
    client, listing_provider, settings, llm_client, tmp_path
):
    prepare(client, listing_provider)
    llm_client.verdict = model_says()
    client.post(VERDICT)

    table = tmp_path / "rules.toml"
    text = settings.affordability_rules_path.read_text()
    table.write_text(re.sub(r"^version = \d+$", "version = 999", text, count=1, flags=re.MULTILINE))
    settings.affordability_rules_path = table

    assert client.get(VERDICT).json()["changed"] == ["rules"]


# Asking and Expected Sale Price are both 595.000: marktconform, so 2,5% off, rounded down to 500.
GUIDE_BID = 580_000


def test_the_guide_bid_goes_into_the_models_input_and_into_the_bid_advice(client, listing_provider, llm_client):
    prepare(client, listing_provider)
    llm_client.verdict = model_says(bid_advice={"opening_bid": GUIDE_BID, "conditions": []})

    advice = client.post(VERDICT).json()["bid_advice"]

    [(sent, _)] = llm_client.rate_calls
    assert sent["guide_bid"]["value"] == GUIDE_BID
    assert advice["guide_bid"]["value"] == GUIDE_BID
    assert advice["guide_bid"]["discount"] == 0.025
    assert advice["guide_bid"]["breakdown"]["prijsstelling"] == {"prijsstelling": "marktconform", "discount": 0.025}
    assert advice["guide_bid"]["weakly_grounded"] is True
    assert advice["guide_bid_deviation_reason"] is None
    assert advice["sold_under_reservation"] is False


def test_a_deviation_inside_the_band_keeps_the_models_reason(client, listing_provider, llm_client):
    prepare(client, listing_provider)
    llm_client.verdict = model_says(
        bid_advice={"opening_bid": 590_000, "conditions": [], "deviation_reason": " Vocht in de kelder. "}
    )

    advice = client.post(VERDICT).json()["bid_advice"]

    assert advice["opening_bid"] == 590_000
    assert advice["guide_bid"]["value"] == GUIDE_BID
    assert advice["guide_bid_deviation_reason"] == "Vocht in de kelder."


def test_an_opening_bid_above_the_asking_price_inside_the_band_is_accepted(client, listing_provider, llm_client):
    # The band around the Guide Bid (580.000) reaches 597.400, above the asking price of 595.000.
    prepare(client, listing_provider)
    llm_client.verdict = model_says(
        bid_advice={"opening_bid": 597_000, "conditions": [], "deviation_reason": "Veel belangstelling."}
    )

    response = client.post(VERDICT)

    assert response.status_code == 201
    assert response.json()["bid_advice"]["opening_bid"] == 597_000


@pytest.mark.parametrize("reason", [None, "", "   "])
def test_an_opening_bid_off_the_guide_bid_without_a_reason_is_rejected(client, listing_provider, llm_client, reason):
    prepare(client, listing_provider)
    llm_client.verdict = model_says(
        bid_advice={"opening_bid": 585_000, "conditions": [], "deviation_reason": reason}
    )

    response = client.post(VERDICT)

    assert response.status_code == 502
    assert response.json()["problems"] == ["deviation_reason_missing"]


# With a 5% discount the Guide Bid is 565.000 and its 3% band runs from 548.050 to 581.950, below
# the asking price of 595.000.
@pytest.mark.parametrize("opening_bid", [548_049, 581_951])
def test_an_opening_bid_outside_the_band_is_rejected(client, listing_provider, llm_client, settings, opening_bid):
    settings.guide_bid.discount_marktconform = 0.05
    prepare(client, listing_provider)
    llm_client.verdict = model_says(
        bid_advice={"opening_bid": opening_bid, "conditions": [], "deviation_reason": "Gebreken."}
    )

    response = client.post(VERDICT)

    assert response.status_code == 502
    assert response.json()["problems"] == ["opening_bid_outside_guide_bid_band"]


@pytest.mark.parametrize("opening_bid", [548_050, 581_950])
def test_an_opening_bid_at_the_edge_of_the_band_is_accepted(client, listing_provider, llm_client, settings, opening_bid):
    settings.guide_bid.discount_marktconform = 0.05
    prepare(client, listing_provider)
    llm_client.verdict = model_says(
        bid_advice={"opening_bid": opening_bid, "conditions": [], "deviation_reason": "Gebreken."}
    )

    assert client.post(VERDICT).status_code == 201


def test_the_guide_bid_figures_come_from_configuration(client, listing_provider, llm_client, settings):
    settings.guide_bid.discount_marktconform = 0.05
    prepare(client, listing_provider)
    llm_client.verdict = model_says(bid_advice={"opening_bid": 565_000, "conditions": []})

    advice = client.post(VERDICT).json()["bid_advice"]

    assert advice["guide_bid"]["value"] == 565_000  # 595.000 * 0,95 = 565.250


def test_a_house_sold_under_reservation_gets_conditions_and_a_note_but_no_guide_bid(
    client, listing_provider, llm_client
):
    prepare(client, listing_provider, raw_status="Verkocht onder voorbehoud")
    llm_client.verdict = model_says(bid_advice={"conditions": ["Reserveringslijst"]})

    advice = client.post(VERDICT).json()["bid_advice"]

    assert client.get("/api/listings").json()[0]["comparison"]["status"] == "sold_under_reservation"
    [(sent, _)] = llm_client.rate_calls
    assert sent["guide_bid"] is None
    assert sent["sold_under_reservation"] is True
    assert advice["opening_bid"] is None
    assert advice["guide_bid"] is None
    assert advice["sold_under_reservation"] is True
    assert advice["conditions"] == ["Reserveringslijst"]


def test_an_opening_bid_on_a_house_sold_under_reservation_is_rejected(client, listing_provider, llm_client):
    prepare(client, listing_provider, raw_status="Verkocht onder voorbehoud")
    llm_client.verdict = model_says(bid_advice={"opening_bid": GUIDE_BID, "conditions": []})

    response = client.post(VERDICT)

    assert response.status_code == 502
    assert response.json()["problems"] == ["opening_bid_when_sold_under_reservation"]


def test_a_long_time_on_the_market_and_a_price_reduction_deepen_the_guide_bids_discount(
    client, listing_provider, llm_client
):
    # Listed at 625.000 on 27 May, 150 days before the fetch, now asking 595.000: 2,5% + 2% + 1%.
    prepare(client, listing_provider, price_history=(PricePoint(date="27 mei 2026", price=625_000),))
    llm_client.verdict = model_says(bid_advice={"opening_bid": 562_000, "conditions": []})

    guide = client.post(VERDICT).json()["bid_advice"]["guide_bid"]

    [(sent, _)] = llm_client.rate_calls
    assert sent["guide_bid"] == guide
    assert guide["value"] == 562_000  # 595.000 * 0,945 = 562.275
    assert guide["discount"] == 0.055
    assert guide["breakdown"]["days_on_market"] == {"days": 150, "discount": 0.02}
    assert guide["breakdown"]["price_reduction"]["discount"] == 0.01
    assert guide["tempo_known"] is True


def test_without_a_price_history_the_guide_bid_says_the_tempo_is_unknown(client, listing_provider, llm_client):
    prepare(client, listing_provider, price_history=())
    llm_client.verdict = model_says(bid_advice={"opening_bid": GUIDE_BID, "conditions": []})

    guide = client.post(VERDICT).json()["bid_advice"]["guide_bid"]

    assert guide["value"] == GUIDE_BID
    assert guide["tempo_known"] is False
    assert list(guide["breakdown"]) == ["prijsstelling"]


def test_the_tempo_figures_come_from_configuration(client, listing_provider, llm_client, settings):
    settings.guide_bid.long_on_market_days = 2
    prepare(client, listing_provider)  # listed three days before the fetch
    llm_client.verdict = model_says(bid_advice={"opening_bid": 574_000, "conditions": []})

    guide = client.post(VERDICT).json()["bid_advice"]["guide_bid"]

    assert guide["breakdown"]["days_on_market"]["discount"] == 0.01
    assert guide["value"] == 574_000  # 595.000 * 0,965 = 574.175


def test_an_older_verdict_keeps_its_prose_and_a_removed_rule_has_no_explanation(
    client, listing_provider, llm_client, settings
):
    prepare(client, listing_provider)
    llm_client.verdict = model_says()
    made = client.post(VERDICT).json()
    older = {k: v for k, v in made.items() if k not in ("id", "version", "created_at", "themes")} | {
        "reasoning": "De vraagprijs is hoog (ask_far_above_woz).",
        "cited_flags": [
            {"id": "ask_far_above_woz", "title": "Vraagprijs ver boven WOZ", "class": "con"},
            {"id": "flood_depth_high", "title": "Overstromingsrisico", "class": "risk"},
        ],
    }
    store.add_verdict(settings.database_path, "80907644", "2026-10-25T09:00:00+00:00", older)

    latest = client.get(VERDICT).json()["verdicts"][0]

    assert latest["reasoning"] == "De vraagprijs is hoog (ask_far_above_woz)."
    removed, current = latest["cited_flags"]
    assert removed["explanation"] is None
    assert "Klimaateffectatlas" in current["explanation"]


def test_the_model_does_not_read_the_flags_explanations(client, listing_provider, llm_client):
    prepare(client, listing_provider, typical_profile() | {"must_haves": ["Tuin"]})
    client.post(VERDICT)

    [(case, _)] = llm_client.rate_calls

    assert case["flags"] and all("explanation" not in flag for flag in case["flags"])
    assert all(flag["explanation"] for flag in client.get("/api/listings/80907644/case").json()["flags"])
