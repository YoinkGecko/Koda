import { context } from "./sharedContext.js";

const page = context.pages()[0] || (await context.newPage());

const result = await getUniversalAxTree(page,"https://www.google.com");
console.log(result.axTree);

await context.close();

export async function getUniversalAxTree(page, url) {
  await page.goto(url, { waitUntil: "domcontentloaded" });
  await page
    .waitForLoadState("domcontentloaded", { timeout: 10000 })
    .catch(() => {});
  await page.waitForLoadState("networkidle", { timeout: 4000 }).catch(() => {});

  let snapshot = "";
  for (let attempt = 0; attempt < 5; attempt++) {
    snapshot = await page
      .locator("body")
      .ariaSnapshot({ mode: "ai", boxes: true })
      .catch(() => "");

    if (/\[ref=e\d+\]/.test(snapshot)) {
      break;
    }
    await page.waitForTimeout(1000);
  }

  if (!snapshot.trim()) {
    snapshot = await page
      .locator("html")
      .ariaSnapshot({ mode: "ai", boxes: true })
      .catch(() => "");
  }

  return {
    url: page.url(),
    title: await page.title().catch(() => ""),
    axTree: snapshot,
  };
}
