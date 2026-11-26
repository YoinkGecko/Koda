import { chromium } from "playwright";
import { GoogleGenAI, Type } from "@google/genai";

const ai = new GoogleGenAI();

const MODELS = [
  "gemini-3.5-flash-lite",
  "gemini-4-hydrogen",
  "gemini-3.1-flash-lite",
];
const LIGHTPANDA_CDP_URL = "ws://127.0.0.1:9222";

const DISTILLER_JS = () => {
  let id = 1;
  const elements = [];
  const interactive = document.querySelectorAll(
    'a, button, input, textarea, select, [role="button"]'
  );

  interactive.forEach((el) => {
    const rect = el.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) return;

    el.setAttribute("data-agent-id", String(id));
    const label =
      el.innerText ||
      el.placeholder ||
      el.getAttribute("aria-label") ||
      el.value ||
      "";
    elements.push(
      `[${id}]<${el.tagName.toLowerCase()}>${label.trim().replace(/\s+/g, " ").slice(0, 45)}`
    );
    id++;
  });

  return elements.join("\n");
};

const batchActionSchema = {
  type: Type.OBJECT,
  properties: {
    steps: {
      type: Type.ARRAY,
      description:
        "Batch consecutive actions on the SAME page (e.g., type then click). Stop batch before any action that navigates to a new page.",
      items: {
        type: Type.OBJECT,
        properties: {
          a: {
            type: Type.STRING,
            enum: ["click", "type", "goto", "scroll", "done"],
            description: "Action type",
          },
          id: {
            type: Type.INTEGER,
            description: "Target [id] from DOM (0 if not applicable)",
          },
          t: {
            type: Type.STRING,
            description: "Text to type, URL for goto, or final answer for done",
          },
        },
        required: ["a", "id", "t"],
      },
    },
  },
  required: ["steps"],
};

async function thinkNextActions(prompt) {
  for (const modelName of MODELS) {
    try {
      const response = await ai.models.generateContent({
        model: modelName,
        contents: prompt,
        config: {
          responseMimeType: "application/json",
          responseSchema: batchActionSchema,
          temperature: 0,
          thinkingConfig: { thinkingLevel: "low" },
        },
      });
      return JSON.parse(response.text).steps;
    } catch (err) {
      if (err.status === 503 || err.status === 429) {
        console.log(`⚠️ ${modelName} busy (${err.status}), switching model...`);
        await new Promise((r) => setTimeout(r, 300));
        continue;
      }
      throw err;
    }
  }
  throw new Error("All models are temporarily overloaded. Try again in a minute.");
}

async function createBrowserSession() {
  try {
    const browser = await chromium.connectOverCDP(LIGHTPANDA_CDP_URL);
    const context = await browser.newContext();
    const page = await context.newPage();
    console.log("🐼 Connected to Lightpanda over CDP");
    return { browser, page, usingLightpanda: true };
  } catch {
    console.log("⚠️ Lightpanda not running on :9222, launching local Chromium...");
    const browser = await chromium.launch({ headless: false });
    const page = await browser.newPage();
    return { browser, page, usingLightpanda: false };
  }
}

async function runAgent(goal, startUrl) {
  const startTime = Date.now();
  const { browser, page, usingLightpanda } = await createBrowserSession();

  if (!usingLightpanda) {
    await page.route("**/*", (route) => {
      const type = route.request().resourceType();
      if (["image", "media", "font", "stylesheet"].includes(type)) {
        route.abort();
      } else {
        route.continue();
      }
    });
  }

  await page.goto(startUrl, { waitUntil: "domcontentloaded" });

  for (let turn = 1; turn <= 12; turn++) {
    const domMap = await page.evaluate(DISTILLER_JS);
    const t0 = Date.now();

    const prompt = `Goal: ${goal}\nURL: ${page.url()}\nElements:\n${domMap}`;
    const steps = await thinkNextActions(prompt);

    console.log(
      `⚡ Turn ${turn} (${Date.now() - t0}ms):`,
      steps.map((s) => `${s.a}[${s.id}]${s.t ? `("${s.t}")` : ""}`).join(" -> ")
    );

    let finished = false;
    try {
      for (const s of steps) {
        if (s.a === "done") {
          console.log(
            `\n✅ Task Complete in ${((Date.now() - startTime) / 1000).toFixed(2)}s:`,
            s.t
          );
          finished = true;
          break;
        } else if (s.a === "goto") {
          await page.goto(s.t, { waitUntil: "domcontentloaded" });
        } else if (s.a === "scroll") {
          await page.evaluate(() => window.scrollBy(0, 700));
        } else if (s.a === "click") {
          await page
            .locator(`[data-agent-id="${s.id}"]`)
            .first()
            .click({ timeout: 2500 });
          await page.waitForLoadState("domcontentloaded").catch(() => {});
        } else if (s.a === "type") {
          const loc = page.locator(`[data-agent-id="${s.id}"]`).first();
          await loc.fill(s.t, { timeout: 2500 });
          if (steps.length === 1) await loc.press("Enter");
        }
      }
    } catch (err) {
      console.log(`Action failed on turn ${turn}, re-reading page:`, err.message);
    }

    if (finished) break;

    await page.waitForTimeout(150);
  }

  //await browser.close();
}

runAgent(
  "Search for 'Playwright documentation' and open the official site",
  "https://duckduckgo.com"
);