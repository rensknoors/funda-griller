import { expect, type Page, test } from "@playwright/test";

const LISTING_URL = "https://www.funda.nl/detail/koop/holtum/huis-buchterweg-15/80907644/";

async function openDossier(page: Page) {
  await page.goto("/");
  const existing = page.getByRole("link", { name: "Buchterweg 15" });
  if (!(await existing.isVisible())) {
    await page.getByLabel("Funda-link").fill(LISTING_URL);
    await page.getByRole("button", { name: "Ophalen" }).click();
  }
  await page.getByRole("link", { name: "Buchterweg 15" }).click();
  await expect(page.getByRole("heading", { name: "Dossier: Buchterweg 15" })).toBeVisible();
  // The Dossier body loads after the header; scroll only once the page has its full length.
  await expect(page.getByRole("complementary", { name: "Overzicht" })).toBeVisible();
  // Let the photo's flight into the header finish; the page is only a picture until then.
  await expect(page.locator("html")).not.toHaveAttribute("data-transition");
}

/** How much of the pinned tabs shows below the topbar; the bar slides its top behind the topbar. */
function visibleTabsHeight(page: Page) {
  return page.evaluate(() => {
    const tabs = document.querySelector("nav.halves")!.getBoundingClientRect();
    const topbar = document.querySelector(".topbar")!.getBoundingClientRect();
    return tabs.bottom - Math.max(tabs.top, topbar.bottom);
  });
}

for (const viewport of [
  { width: 1280, height: 800 },
  { width: 390, height: 844 },
]) {
  test(`the Dossier/Oordeel tabs stay pinned under the topbar at ${viewport.width}px`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await openDossier(page);
    const tabs = page.getByRole("navigation", { name: "Woning" });
    await expect(tabs).not.toHaveAttribute("data-stuck");

    await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
    await expect(tabs).toHaveAttribute("data-stuck", "");
    const oordeel = tabs.getByRole("link", { name: "Oordeel", exact: true });
    await expect(oordeel).toBeInViewport();
    // Wait out the slide before hit-testing: only a strip of the tabs shows under the topbar.
    await expect.poll(() => visibleTabsHeight(page)).toBeLessThan(50);
    // Pinned flush under the topbar: exactly --tabs-h shows, the rest tucked behind the topbar.
    const pinned = await page.evaluate(() => {
      const tabs = document.querySelector("nav.halves")!.getBoundingClientRect();
      const topbar = document.querySelector(".topbar")!.getBoundingClientRect();
      const tabsH = parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--tabs-h"));
      return { shown: tabs.bottom - topbar.bottom, tabsH, tucked: tabs.top <= topbar.bottom };
    });
    expect(Math.abs(pinned.shown - pinned.tabsH)).toBeLessThanOrEqual(1);
    expect(pinned.tucked).toBe(true);
    expect(
      await oordeel.evaluate((link) => {
        const box = link.getBoundingClientRect();
        const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
        return hit !== null && (link === hit || link.contains(hit));
      }),
    ).toBe(true);

    await oordeel.click();
    await expect(page.getByRole("heading", { name: "Oordeel: Buchterweg 15" })).toBeVisible();
  });
}

test("an Op deze pagina link lands its heading below the pinned tabs", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await openDossier(page);
  const links = page.getByRole("navigation", { name: "Op deze pagina" }).getByRole("link");
  const last = links.last();
  const target = (await last.getAttribute("href"))!.slice(1);
  await last.click();

  const tabs = page.getByRole("navigation", { name: "Woning" });
  await expect(tabs).toHaveAttribute("data-stuck", "");
  await expect.poll(() => visibleTabsHeight(page)).toBeLessThan(50);
  const tabsBottom = await tabs.evaluate((nav) => nav.getBoundingClientRect().bottom);
  const headingTop = await page
    .locator(`[id="${target}"]`)
    .evaluate((section) => (section.querySelector("h2") ?? section).getBoundingClientRect().top);
  expect(headingTop).toBeGreaterThanOrEqual(tabsBottom);
});
