import { chromium } from "playwright";
import path from "node:path";
import { fileURLToPath } from "node:url";

const userDataDir = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "playwright-chrome-profile"
);
let contextPromise;

export async function getSharedBrowserContext() {
  if (!contextPromise) {
    contextPromise = chromium
      .launchPersistentContext(userDataDir, {
        headless: false,
        channel: "chrome",
        chromiumSandbox: true,
      })
      .catch((error) => {
        contextPromise = undefined;
        throw error;
      });
  }
  return contextPromise;
}

export async function getSharedBrowserPage() {
  const context = await getSharedBrowserContext();
  const pages = context.pages();
  return pages[0] || context.newPage();
}

export async function closeSharedBrowserContext() {
  const pendingContext = contextPromise;
  if (!pendingContext) return;

  try {
    const context = await pendingContext;
    await context.close();
  } finally {
    if (contextPromise === pendingContext) contextPromise = undefined;
  }
}
