import { expect, test } from "@playwright/test";

const LISTING_URL = "https://www.funda.nl/detail/koop/holtum/huis-buchterweg-15/80907644/";

const PROFILE = {
  household: [{ role: "adult", birth_date: "1988-04-12" }],
  gross_annual_income: 95000,
  assets: { savings: 40000, investments: 15000 },
  current_home: { value: 400000, outstanding_mortgage: 220000, selling_costs: 8000 },
  renovation_tolerance: 3,
};

test("profile, URL, dossier and oordeel with biedadvies; a profile edit makes it achterhaald", async ({
  page,
  request,
}) => {
  await request.put("/api/buyer-profile", { data: PROFILE });
  await page.goto("/");
  await page.getByLabel("Funda-link").fill(LISTING_URL);
  await page.getByRole("button", { name: "Ophalen", exact: true }).click();
  await page.getByRole("link", { name: "Buchterweg 15" }).click();
  await expect(page.getByRole("heading", { name: "Dossier: Buchterweg 15" })).toBeVisible();

  await page.getByRole("link", { name: "Oordeel", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Oordeel: Buchterweg 15" })).toBeVisible();
  await expect(page.getByText("Nog geen oordeel")).toBeVisible();
  await page.getByRole("button", { name: "Oordeel opvragen" }).click();

  const tier = page.getByRole("region", { name: "Oordeel", exact: true });
  await expect(tier.getByText("Overwegen", { exact: true })).toBeVisible();
  const advies = page.getByRole("region", { name: "Biedadvies" });
  const bedragen = advies.getByRole("group", { name: "Bedragen" });
  await expect(bedragen.getByText("Openingsbod", { exact: true })).toBeVisible();
  // No vergelijkbare woningen fetched: the verwachte verkoopprijs is the WOZ-waarde in today's prices
  // (€ 420.289) and the Maximumbod that plus 5%, and says it is weak. The fake model opens € 1.000 above the
  // Richtbod (hoog ingezet: 6% off), so the Richtbod shows with the model's reason.
  await expect(bedragen.getByText("€ 441.303", { exact: true })).toBeVisible();
  await expect(bedragen.getByText("€ 396.000", { exact: true })).toBeVisible();
  await expect(bedragen.getByText(/Richtbod\s€\s395\.000: Vocht in de kelder\./)).toBeVisible();
  // The scale above draws the same bid as one stretch.
  await expect(advies.getByRole("figure").getByText("Biedruimte: Openingsbod € 396.000, Maximumbod € 441.303", { exact: false })).toBeAttached();
  await expect(advies.getByRole("figure").getByText("Verwachte verkoopprijs € 420.289", { exact: false })).toBeAttached();
  await expect(advies.getByText(/Zwak onderbouwd: de verwachte verkoopprijs rust op de WOZ-waarde/)).toBeVisible();
  // Monthly costs are at the verwachte verkoopprijs.
  await expect(advies.getByText("Netto maandlasten bij verwachte verkoopprijs")).toBeVisible();
  await expect(advies.getByText("Bouwkundige keuring")).toBeVisible();
  await advies.getByText("Hoe berekend").click();
  await expect(advies.getByText("Betaalruimte: tot € 667.928")).toBeVisible();
  await expect(advies.getByText("Hypotheekrente: met NHG marktrente 4,4% (2 november 2026); zonder NHG marktrente 4,78% (2 november 2026)")).toBeVisible();
  await expect(advies.getByText("Verwachte verkoopprijs € 420.289 + 5%: € 441.303")).toBeVisible();
  const redenering = page.getByRole("region", { name: "Redenering" });
  // The decisive thema first, the rest below it, each with its conclusion.
  await expect(redenering.getByRole("heading", { level: 3 })).toHaveText(["Gaf de doorslag", "Woog minder zwaar"]);
  await expect(redenering.getByRole("listitem").filter({ hasText: "Prijs en budget" })).toContainText(
    "De vraagprijs ligt ver boven de WOZ-waarde.",
  );
  await expect(redenering.getByText(/[a-z]_[a-z]/)).toHaveCount(0);
  // A Signaal explains itself on hover and on keyboard focus; Escape closes it.
  const signaal = redenering.getByRole("link", { name: /Overstromingsrisico/ });
  const uitleg = page.locator(".tooltip", { hasText: "Klimaateffectatlas" });
  await expect(signaal).toHaveAccessibleDescription(/^Risico\. Bij een overstroming met kleine kans/);
  await signaal.hover();
  await expect(uitleg).toBeVisible();
  await page.mouse.move(0, 0);
  await expect(uitleg).toBeHidden();
  // A key press first, so the focus counts as the keyboard's.
  await page.keyboard.press("Tab");
  await signaal.focus();
  await expect(uitleg).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(uitleg).toBeHidden();
  await expect(page.getByText(/Koperprofiel versie \d+/).first()).toBeVisible();

  await request.put("/api/buyer-profile", { data: { ...PROFILE, renovation_tolerance: 2 } });
  await page.getByRole("link", { name: "Dossier", exact: true }).click();
  await page.getByRole("link", { name: "Oordeel", exact: true }).click();

  await expect(page.getByText("Dit oordeel is gebaseerd op een oudere versie")).toBeVisible();
  await expect(page.getByText("Achterhaald").first()).toBeVisible();
  await page.getByRole("button", { name: "Oordeel opnieuw draaien" }).click();
  await expect(page.getByText("Dit oordeel is gebaseerd op een oudere versie")).toBeHidden();
  await expect(page.getByText("Eerdere oordelen (1)")).toBeVisible();

  await redenering.getByRole("link", { name: /Overstromingsrisico/ }).click();
  await expect(page.getByRole("heading", { name: "Dossier: Buchterweg 15" })).toBeVisible();

  // The list shows the Oordeel tier; saving the koperprofiel says how many Oordelen it changes.
  await page.getByRole("link", { name: "Terug naar woningen" }).click();
  await page.getByRole("button", { name: "Lijst", exact: true }).click();
  const row = page.getByRole("table", { name: "Woningen" }).getByRole("row", { name: /Buchterweg 15/ });
  await expect(row.getByText("Overwegen")).toBeVisible();
  await page.getByRole("navigation", { name: "Hoofdmenu" }).getByRole("link", { name: "Koperprofiel" }).click();
  await page.getByRole("button", { name: "Opslaan" }).click();
  await expect(page.getByText("Dit verandert 1 oordeel.")).toBeVisible();
  await page.getByRole("link", { name: "Naar de woningen" }).click();

  await row.getByRole("button", { name: "Acties" }).click();
  await page.getByRole("menuitem", { name: "Oordeel opnieuw draaien" }).click();
  await row.getByRole("link", { name: "Buchterweg 15" }).click();
  await page.getByRole("link", { name: "Oordeel", exact: true }).click();
  await expect(page.getByText("Eerdere oordelen (2)")).toBeVisible();
  await expect(page.getByText("Dit oordeel is gebaseerd op een oudere versie")).toBeHidden();
});

test("a model failure shows the backend's reason, such as a missing API key", async ({ page, request }) => {
  await request.put("/api/buyer-profile", { data: PROFILE });
  await page.route("**/api/listings/80907644/verdict", (route) =>
    route.request().method() === "POST"
      ? route.fulfill({ status: 502, json: { code: "llm_unavailable", reason: "no Gemini API key configured" } })
      : route.fallback(),
  );
  await page.goto("/");
  await page.getByLabel("Funda-link").fill(LISTING_URL);
  await page.getByRole("button", { name: "Ophalen", exact: true }).click();
  await page.getByRole("link", { name: "Buchterweg 15" }).click();
  await page.getByRole("link", { name: "Oordeel", exact: true }).click();
  await page.getByRole("button", { name: /^Oordeel (opvragen|opnieuw draaien)$/ }).first().click();

  await expect(page.getByRole("alert")).toContainText("no Gemini API key configured");
});
