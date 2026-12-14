import {
  closeSharedBrowserContext,
  getSharedBrowserPage,
} from "../sharedContext.js";

const AX_ID_ATTRIBUTE = "data-koda-browser-ax-id";
const MAX_PAGE_TEXT = 24000;
const INTERACTIVE_ROLES = new Set([
  "button",
  "link",
  "textbox",
  "searchbox",
  "combobox",
  "checkbox",
  "radio",
  "switch",
  "tab",
  "menuitem",
]);
const GMAIL_SAFE_LABELS = new Set([
  "back",
  "close",
  "compose",
  "drafts",
  "google apps",
  "help",
  "inbox",
  "main menu",
  "more",
  "next",
  "previous",
  "refresh",
  "search",
  "search mail",
  "sent",
  "settings",
  "snoozed",
  "starred",
]);

let snapshotElements = new Map();
let snapshotPage = null;

function cleanLabel(value) {
  return String(value || "")
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 120);
}

function clearSnapshot() {
  snapshotElements = new Map();
  snapshotPage = null;
}

async function getGmailPage({ openInbox = false } = {}) {
  const page = await getSharedBrowserPage();
  if (
    new URL(page.url()).hostname !== "mail.google.com" ||
    openInbox
  ) {
    clearSnapshot();
    await page.goto("https://mail.google.com/mail/u/0/#inbox", {
      waitUntil: "domcontentloaded",
      timeout: 30000,
    });
  }
  if (/accounts\.google\.com|\/signin/i.test(page.url())) {
    throw new Error("The saved Chrome profile is not signed in to Gmail");
  }
  return page;
}

export async function getAccessibilityTree() {
  const page = await getSharedBrowserPage();
  const pageUrl = new URL(page.url());
  const isGmail = pageUrl.hostname === "mail.google.com";
  const client = await page.context().newCDPSession(page);
  const elements = [];
  clearSnapshot();
  snapshotPage = page;

  try {
    await client.send("DOM.enable");
    await client.send("DOM.getDocument", { depth: 0 });
    const { nodes } = await client.send("Accessibility.getFullAXTree");
    await page.evaluate((attribute) => {
      document.querySelectorAll(`[${attribute}]`).forEach((element) => {
        element.removeAttribute(attribute);
      });
    }, AX_ID_ATTRIBUTE);

    for (const node of nodes) {
      const role = node.role?.value;
      const name = cleanLabel(node.name?.value);
      if (
        node.ignored ||
        !node.backendDOMNodeId ||
        !INTERACTIVE_ROLES.has(role) ||
        !name
      ) {
        continue;
      }
      if (isGmail && !GMAIL_SAFE_LABELS.has(name.toLowerCase())) continue;

      const id = elements.length + 1;
      const { nodeIds } = await client.send(
        "DOM.pushNodesByBackendIdsToFrontend",
        { backendNodeIds: [node.backendDOMNodeId] }
      );
      const [nodeId] = nodeIds;
      if (!nodeId) continue;
      const { node: domNode } = await client.send("DOM.describeNode", { nodeId });
      const attributePairs = domNode.attributes || [];
      const attributes = new Map(
        Array.from({ length: attributePairs.length / 2 }, (_, index) => [
          attributePairs[index * 2],
          attributePairs[index * 2 + 1],
        ])
      );
      if (attributes.get("type")?.toLowerCase() === "password") continue;
      await client.send("DOM.setAttributeValue", {
        nodeId,
        name: AX_ID_ATTRIBUTE,
        value: String(id),
      });
      snapshotElements.set(String(id), {
        id,
        role,
        name,
        inputType: attributes.get("type") || "",
      });
      elements.push({ id, role, name });
      if (elements.length >= 100) break;
    }
  } finally {
    await client.detach();
  }

  return {
    origin: pageUrl.origin,
    elements,
  };
}

export function describeAccessibilityElement(id) {
  const element = snapshotElements.get(String(id));
  if (!element) {
    throw new Error("That browser element is no longer available; request a fresh snapshot");
  }
  return element;
}

export async function clickAccessibilityElement(id) {
  const element = describeAccessibilityElement(id);
  if (snapshotPage !== (await getSharedBrowserPage())) {
    clearSnapshot();
    throw new Error("The browser page changed; request a fresh accessibility snapshot");
  }
  await snapshotPage
    .locator(`[${AX_ID_ATTRIBUTE}="${element.id}"]`)
    .click({ timeout: 5000 });
  clearSnapshot();
  return { clicked: element.name, role: element.role };
}

export async function typeIntoAccessibilityElement(id, text) {
  const element = describeAccessibilityElement(id);
  if (!["textbox", "searchbox", "combobox"].includes(element.role)) {
    throw new Error("Text can only be entered into a text field from the latest snapshot");
  }
  if (snapshotPage !== (await getSharedBrowserPage())) {
    clearSnapshot();
    throw new Error("The browser page changed; request a fresh accessibility snapshot");
  }
  const locator = snapshotPage.locator(`[${AX_ID_ATTRIBUTE}="${element.id}"]`);
  const inputType = await locator.getAttribute("type");
  if (inputType?.toLowerCase() === "password") {
    throw new Error("Koda cannot enter passwords into browser pages");
  }
  await locator.fill(text, { timeout: 5000 });
  clearSnapshot();
  return { typedInto: element.name, characters: text.length };
}

export async function navigateBrowser(url) {
  const page = await getSharedBrowserPage();
  clearSnapshot();
  await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30000 });
  return { origin: new URL(page.url()).origin };
}

export async function getCurrentBrowserPageInfo() {
  const page = await getSharedBrowserPage();
  const url = new URL(page.url());
  url.search = "";
  url.hash = "";
  return { url: url.toString(), origin: url.origin, hostname: url.hostname };
}

export async function readCurrentPageText() {
  const page = await getSharedBrowserPage();
  const url = new URL(page.url());
  if (!["http:", "https:"].includes(url.protocol)) {
    throw new Error("Open a public HTTP or HTTPS page before reading its content");
  }
  await page.waitForFunction(
    () => Boolean(document.body?.innerText.trim()),
    null,
    { timeout: 15000 }
  );
  const main = page.locator("main").first();
  const mainText = (await main.count()) ? await main.innerText() : "";
  const text = (mainText.trim() || (await page.locator("body").innerText())).trim();
  if (!text) throw new Error("The current page has no readable text");
  return {
    url: await getCurrentBrowserPageInfo().then((info) => info.url),
    content: text.slice(0, MAX_PAGE_TEXT),
    truncated: text.length > MAX_PAGE_TEXT,
  };
}

export async function readRecentMail(count) {
  const page = await getGmailPage({ openInbox: true });
  const rows = page.locator("tr.zA");
  try {
    await rows.first().waitFor({ state: "visible", timeout: 30000 });
  } catch (error) {
    if (error.name !== "TimeoutError") throw error;
    if (/accounts\.google\.com|\/signin/i.test(page.url())) {
      throw new Error("The saved Chrome profile is not signed in to Gmail");
    }
    throw new Error(
      "Gmail did not show any inbox messages after waiting 30 seconds; verify the saved profile is signed in and retry"
    );
  }
  await page.waitForTimeout(1750);

  const messages = await rows.evaluateAll((items, limit) =>
    items.slice(0, limit).map((row) => {
      const text = (selector) =>
        row.querySelector(selector)?.textContent?.replace(/\s+/g, " ").trim() || "";
      const sender =
        row.querySelector(".yW span[email]")?.getAttribute("name") ||
        text(".yW");
      const date =
        row.querySelector("td.xW span[title]")?.getAttribute("title") ||
        text("td.xW");
      return {
        sender,
        subject: text(".bog") || text(".bqe"),
        snippet: text(".y2"),
        date,
      };
    }),
    count
  );
  if (!messages.length) {
    throw new Error("No Gmail messages were visible in the saved Chrome profile");
  }
  return messages;
}

export async function createGmailDraft({ to, subject, body }) {
  const page = await getGmailPage();
  const { elements } = await getAccessibilityTree();
  const compose = elements.find(
    (element) => element.role === "button" && element.name.toLowerCase() === "compose"
  );
  if (!compose) throw new Error("Could not find Gmail's Compose button in the accessibility tree");
  await clickAccessibilityElement(compose.id);

  if (to) {
    const recipient = page
      .locator('input[aria-label="To recipients"], input[name="to"], input[peoplekit-id]')
      .first();
    await recipient.waitFor({ state: "visible", timeout: 10000 });
    await recipient.fill(to);
    await recipient.press("Enter");
  }

  const subjectField = page.locator('input[name="subjectbox"]').first();
  await subjectField.waitFor({ state: "visible", timeout: 10000 });
  await subjectField.fill(subject);

  const bodyField = page
    .locator('div[aria-label="Message Body"][contenteditable="true"], div[role="textbox"][aria-label*="Message Body"]')
    .first();
  await bodyField.waitFor({ state: "visible", timeout: 10000 });
  await bodyField.fill(body);
  await page.waitForTimeout(700);
  clearSnapshot();
  return { draftSaved: true, sent: false };
}

export async function closeBrowserSession() {
  clearSnapshot();
  await closeSharedBrowserContext();
}

export const browserSession = {
  getAccessibilityTree,
  describeAccessibilityElement,
  clickAccessibilityElement,
  typeIntoAccessibilityElement,
  navigateBrowser,
  getCurrentBrowserPageInfo,
  readCurrentPageText,
  readRecentMail,
  createGmailDraft,
  close: closeBrowserSession,
};
