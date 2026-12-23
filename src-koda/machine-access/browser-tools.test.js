import assert from "node:assert/strict";
import test from "node:test";
import { createBrowserTools } from "./browser-tools.js";

function createTools({ approved = true, browserSession = {} } = {}) {
  const approvals = [];
  const logs = [];
  const tools = createBrowserTools({
    requestApproval: async (title, message) => {
      approvals.push({ title, message });
      return { approved, decision: approved ? "approved" : "denied" };
    },
    logAction: async (message) => logs.push(message),
    browserSession: {
      navigateBrowser: async (url) => ({ origin: new URL(url).origin }),
      getAccessibilityTree: async () => ({
        origin: "https://example.com",
        elements: [{ id: 1, role: "button", name: "Open menu" }],
      }),
      getCurrentBrowserPageInfo: async () => ({
        url: "https://ai.google.dev/gemini-api/docs/pricing",
        origin: "https://ai.google.dev",
        hostname: "ai.google.dev",
      }),
      readCurrentPageText: async () => ({
        url: "https://ai.google.dev/gemini-api/docs/pricing",
        content: "Public documentation",
        truncated: false,
      }),
      describeAccessibilityElement: (id) => ({
        id: Number(id),
        role: "button",
        name: "Open menu",
      }),
      clickAccessibilityElement: async (id) => ({ clicked: String(id) }),
      typeIntoAccessibilityElement: async (id, text) => ({
        typedInto: String(id),
        characters: text.length,
      }),
      readRecentMail: async () => [
        {
          sender: "Sender",
          subject: "Private subject",
          snippet: "Private snippet",
          date: "Today",
        },
      ],
      createGmailDraft: async (draft) => ({
        draftSaved: true,
        sent: false,
        to: draft.to,
      }),
      ...browserSession,
    },
  });
  return { tools, approvals, logs };
}

test("validates website URLs and requests approval before navigation", async () => {
  let openedUrl;
  const denied = createTools({
    approved: false,
    browserSession: {
      navigateBrowser: async (url) => {
        openedUrl = url;
      },
    },
  });

  const deniedResult = await denied.tools.execute("browser_open_url", {
    url: "https://example.com",
  });
  assert.equal(deniedResult.denied, true);
  assert.equal(openedUrl, undefined);
  assert.match(denied.approvals[0].message, /https:\/\/example\.com/);
  await assert.rejects(
    denied.tools.execute("browser_open_url", { url: "javascript:alert(1)" }),
    /Only HTTP or HTTPS/
  );
  assert.equal(denied.approvals.length, 1);
});

test("snapshots controls without approval and blocks dangerous clicks", async () => {
  const tools = createTools();
  const snapshot = await tools.tools.execute("browser_accessibility_snapshot");
  assert.equal(snapshot.result.elements[0].name, "Open menu");
  assert.equal(tools.approvals.length, 0);
  const clicked = await tools.tools.execute("browser_click", { elementId: 1 });
  assert.deepEqual(clicked.result, { clicked: "1" });
  assert.equal(tools.approvals.length, 1);

  const dangerous = createTools({
    browserSession: {
      describeAccessibilityElement: () => ({
        id: 2,
        role: "button",
        name: "Send",
      }),
    },
  });
  await assert.rejects(
    dangerous.tools.execute("browser_click", { elementId: 2 }),
    /not supported/
  );
  assert.equal(dangerous.approvals.length, 0);
});

test("reads public documentation only after approval and blocks Gmail page text", async () => {
  let pageReads = 0;
  const tools = createTools({
    browserSession: {
      readCurrentPageText: async () => {
        pageReads++;
        return { url: "https://ai.google.dev/gemini-api/docs/pricing", content: "Prices", truncated: false };
      },
    },
  });

  const result = await tools.tools.execute("browser_read_page");
  assert.equal(pageReads, 1);
  assert.equal(result.result.content, "Prices");
  assert.match(tools.approvals[0].message, /send it to Gemini/);

  const privatePage = createTools({
    browserSession: {
      getCurrentBrowserPageInfo: async () => ({
        url: "https://mail.google.com/mail/u/0/#inbox",
        origin: "https://mail.google.com",
        hostname: "mail.google.com",
      }),
      readCurrentPageText: async () => {
        pageReads++;
      },
    },
  });
  await assert.rejects(
    privatePage.tools.execute("browser_read_page"),
    /public, non-account page/
  );
  assert.equal(pageReads, 1);
  assert.equal(privatePage.approvals.length, 0);
});

test("keeps approved recent Gmail content as a private local result", async () => {
  let requestedCount;
  const tools = createTools({
    browserSession: {
      readRecentMail: async (count) => {
        requestedCount = count;
        return [
          {
            sender: "Sender",
            subject: "Private subject",
            snippet: "Private snippet",
            date: "Today",
          },
        ];
      },
    },
  });
  const result = await tools.tools.execute("browser_read_recent_mail", { count: 20 });

  assert.equal(requestedCount, 20);
  assert.equal(result.privateOutput, true);
  assert.match(result.message, /Private subject/);
  assert.match(tools.approvals[0].message, /will not be sent to Gemini/);
  assert.deepEqual(tools.logs, [
    "Reading recent Gmail messages locally",
    "Recent Gmail messages read locally",
  ]);
});

test("requires explicit approval before creating an unsent Gmail draft", async () => {
  let createdDraft;
  const tools = createTools({
    approved: false,
    browserSession: {
      createGmailDraft: async (draft) => {
        createdDraft = draft;
      },
    },
  });

  const result = await tools.tools.execute("browser_create_draft", {
    to: "person@example.com",
    subject: "Hello",
    body: "A draft body",
  });

  assert.equal(result.denied, true);
  assert.equal(createdDraft, undefined);
  assert.match(tools.approvals[0].message, /will not send this email/);

  const approved = createTools({
    browserSession: {
      createGmailDraft: async (draft) => {
        createdDraft = draft;
        return { draftSaved: true, sent: false };
      },
    },
  });
  const longSubject = "Long subject ".repeat(25);
  const saved = await approved.tools.execute("browser_create_draft", {
    to: "person@example.com",
    subject: longSubject,
    body: "A draft body",
  });
  assert.equal(saved.result.sent, false);
  assert.equal(createdDraft.subject, longSubject);
  assert.equal(createdDraft.body, "A draft body");
});
