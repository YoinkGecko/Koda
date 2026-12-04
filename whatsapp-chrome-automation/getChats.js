import { context } from "./sharedContext.js";

const page = context.pages()[0] || (await context.newPage());
await page.goto("https://web.whatsapp.com/");

// Wait for #pane-side (on first run, gives you 2 minutes to scan the QR code)
const pane = page.locator("#pane-side");
await pane.waitFor({ state: "visible", timeout: 120000 });
await page.waitForTimeout(1500);

const seen = new Set();
const allChatRows = [];
let previousScrollTop = -1;

// Scroll through #pane-side and collect each chat row's AXTree
while (true) {
  const rows = pane.locator('[role="listitem"], [role="row"]');
  const count = await rows.count();

  for (let i = 0; i < count; i++) {
    try {
      const rowAx = await rows.nth(i).ariaSnapshot({ timeout: 2000 });
      if (rowAx && !seen.has(rowAx)) {
        seen.add(rowAx);
        allChatRows.push(rowAx);
      }
    } catch {
      // Ignore rows unmounted mid-scroll by React virtualization
    }
  }

  const { scrollTop, scrollHeight, clientHeight } = await pane.evaluate(
    (el) => {
      el.scrollTop += Math.floor(el.clientHeight * 0.7);
      return {
        scrollTop: el.scrollTop,
        scrollHeight: el.scrollHeight,
        clientHeight: el.clientHeight,
      };
    },
  );

  await page.waitForTimeout(500);

  if (
    scrollTop === previousScrollTop ||
    scrollTop + clientHeight >= scrollHeight
  ) {
    break;
  }
  previousScrollTop = scrollTop;
}

console.log(`Captured ${allChatRows.length} chats:\n`);
console.log(allChatRows.join("\n---\n"));

await context.close();
