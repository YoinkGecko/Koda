import { browserSession as defaultBrowserSession } from "./browser-session.js";

const MAX_BROWSER_TEXT = 5000;
const BLOCKED_CLICK_LABEL = /\b(?:send|delete|trash|archive|submit|pay|purchase|buy|remove)\b/i;
const PRIVATE_PAGE_HOSTS = new Set([
  "accounts.google.com",
  "calendar.google.com",
  "contacts.google.com",
  "docs.google.com",
  "drive.google.com",
  "mail.google.com",
  "photos.google.com",
]);

export const BROWSER_TOOL_DEFINITIONS = [
  {
    name: "browser_open_url",
    description:
      "Open a user-requested HTTP or HTTPS website in the saved Chrome session. Requires approval.",
    parameters: { url: "HTTP or HTTPS URL to open" },
  },
  {
    name: "browser_accessibility_snapshot",
    description:
      "Read an accessibility tree of interactive controls on the current page. Gmail message content and dynamic Gmail labels are excluded.",
    parameters: {},
  },
  {
    name: "browser_read_page",
    description:
      "Read visible text from the current public documentation page. Requires approval because page text will be sent to Gemini for summarization. Do not use for private or account pages.",
    parameters: {},
  },
  {
    name: "browser_click",
    description:
      "Click an interactive element by its ID from the latest browser accessibility snapshot. Requires approval. Sending, deletion, archiving, and payment controls are blocked.",
    parameters: { elementId: "element ID from the latest accessibility snapshot" },
  },
  {
    name: "browser_type",
    description:
      "Enter text into a non-password text field by ID from the latest browser accessibility snapshot. Requires approval.",
    parameters: {
      elementId: "text field ID from the latest accessibility snapshot",
      text: "text to enter",
    },
  },
  {
    name: "browser_read_recent_mail",
    description:
      "Read the most recent Gmail message headers and snippets from the saved Chrome profile. Requires approval. Email data is returned only to the local chat and is not sent to Gemini.",
    parameters: { count: "number of recent messages to read, 1 to 20" },
  },
  {
    name: "browser_create_draft",
    description:
      "Create an unsent Gmail draft in the saved Chrome profile. Requires approval. Never sends email.",
    parameters: {
      to: "recipient email address, or empty string if none",
      subject: "draft subject",
      body: "draft body",
    },
  },
];

function normalizeUrl(value) {
  if (typeof value !== "string" || value.length > 2048) {
    throw new Error("Provide an HTTP or HTTPS URL shorter than 2,048 characters");
  }
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error("The browser URL is invalid");
  }
  if (
    !["http:", "https:"].includes(url.protocol) ||
    url.username ||
    url.password
  ) {
    throw new Error("Only HTTP or HTTPS URLs without embedded credentials are allowed");
  }
  return url.toString();
}

function validateDraft({ to, subject, body }) {
  if (
    typeof to !== "string" ||
    to.length > 254 ||
    /[\r\n]/.test(to) ||
    (to && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to))
  ) {
    throw new Error("Provide a valid recipient email address or leave it empty");
  }
  if (typeof subject !== "string" || subject.length > 250 || /[\u0000-\u0008]/.test(subject)) {
    throw new Error("Draft subject must be text no longer than 250 characters");
  }
  if (
    typeof body !== "string" ||
    !body.trim() ||
    body.length > MAX_BROWSER_TEXT ||
    body.includes("\0")
  ) {
    throw new Error("Draft body must contain text and be no longer than 5,000 characters");
  }
}

function validateText(value) {
  if (
    typeof value !== "string" ||
    !value ||
    value.length > MAX_BROWSER_TEXT ||
    value.includes("\0")
  ) {
    throw new Error("Browser text must be non-empty and no longer than 5,000 characters");
  }
}

export function createBrowserTools({
  requestApproval,
  logAction = async () => {},
  browserSession = defaultBrowserSession,
} = {}) {
  if (typeof requestApproval !== "function") {
    throw new Error("A local approval function is required for browser actions");
  }

  async function approve(title, message, relatedId, action) {
    const permission = await requestApproval(title, message, relatedId);
    if (!permission.approved) {
      return {
        ok: false,
        denied: true,
        decision: permission.decision || "timed_out",
        message: "The browser action was not performed.",
      };
    }
    await logAction(`Executing browser action: ${action}`, relatedId);
    const result = await action();
    await logAction(`Browser action completed: ${action}`, relatedId);
    return { ok: true, result };
  }

  async function execute(name, rawArgs = {}, relatedId) {
    if (!rawArgs || typeof rawArgs !== "object" || Array.isArray(rawArgs)) {
      throw new Error("Browser tool arguments must be a JSON object");
    }
    switch (name) {
      case "browser_open_url": {
        const url = normalizeUrl(rawArgs.url);
        return approve(
          "Approve website navigation",
          `Open ${url} in the saved Chrome profile.`,
          relatedId,
          async () => browserSession.navigateBrowser(url)
        );
      }
      case "browser_accessibility_snapshot":
        return {
          ok: true,
          result: await browserSession.getAccessibilityTree(),
        };
      case "browser_read_page": {
        const pageInfo = await browserSession.getCurrentBrowserPageInfo();
        if (
          !pageInfo.url.startsWith("https://") ||
          PRIVATE_PAGE_HOSTS.has(pageInfo.hostname) ||
          [...PRIVATE_PAGE_HOSTS].some((host) => pageInfo.hostname.endsWith(`.${host}`))
        ) {
          throw new Error("Page text can only be shared from an HTTPS public, non-account page");
        }
        return approve(
          "Approve public page text sharing",
          `Read the visible text from ${pageInfo.url} and send it to Gemini to answer your request. Approve only for public, non-sensitive pages.`,
          relatedId,
          async () => browserSession.readCurrentPageText()
        );
      }
      case "browser_click": {
        const element = browserSession.describeAccessibilityElement(rawArgs.elementId);
        if (BLOCKED_CLICK_LABEL.test(element.name)) {
          throw new Error("This browser action is not supported");
        }
        return approve(
          "Approve browser click",
          `Click the ${element.role} labelled "${element.name}" on the current page.`,
          relatedId,
          async () => browserSession.clickAccessibilityElement(rawArgs.elementId)
        );
      }
      case "browser_type": {
        validateText(rawArgs.text);
        const element = browserSession.describeAccessibilityElement(rawArgs.elementId);
        if (
          !["textbox", "searchbox", "combobox"].includes(element.role) ||
          element.inputType?.toLowerCase() === "password"
        ) {
          throw new Error("Text can only be entered into a non-password text field");
        }
        return approve(
          "Approve browser text entry",
          `Enter this text into "${element.name}":\n\n${rawArgs.text}`,
          relatedId,
          async () =>
            browserSession.typeIntoAccessibilityElement(
              rawArgs.elementId,
              rawArgs.text
            )
        );
      }
      case "browser_read_recent_mail": {
        const count = rawArgs.count ?? 5;
        if (!Number.isInteger(count) || count < 1 || count > 20) {
          throw new Error("Read between 1 and 20 recent Gmail messages");
        }
        const permission = await requestApproval(
          "Approve local Gmail read",
          `Read up to ${count} recent Gmail message headers and snippets from the saved Chrome profile. They will be shown only in this local chat and will not be sent to Gemini.`,
          relatedId
        );
        if (!permission.approved) {
          return {
            ok: false,
            denied: true,
            decision: permission.decision || "timed_out",
            message: "The Gmail messages were not read.",
          };
        }
        await logAction("Reading recent Gmail messages locally", relatedId);
        const messages = await browserSession.readRecentMail(count);
        await logAction("Recent Gmail messages read locally", relatedId);
        const summary = messages
          .map(
            (mail, index) =>
              `${index + 1}. ${mail.date || "Date unknown"} — ${mail.sender || "Unknown sender"}\n` +
              `Subject: ${mail.subject || "(no subject)"}\n` +
              `${mail.snippet || ""}`
          )
          .join("\n\n");
        return {
          ok: true,
          privateOutput: true,
          message: `Recent Gmail messages:\n\n${summary}`,
        };
      }
      case "browser_create_draft": {
        const draft = {
          to: rawArgs.to ?? "",
          subject: rawArgs.subject,
          body: rawArgs.body,
        };
        validateDraft(draft);
        return approve(
          "Approve Gmail draft",
          `Create an unsent Gmail draft${draft.to ? ` to ${draft.to}` : ""}.\n\n` +
            `Subject: ${draft.subject || "(no subject)"}\n\n${draft.body}\n\n` +
            "Koda will not send this email.",
          relatedId,
          async () => browserSession.createGmailDraft(draft)
        );
      }
      default:
        throw new Error("That browser tool is not available");
    }
  }

  return {
    definitions: BROWSER_TOOL_DEFINITIONS,
    execute,
    close: () => browserSession.close?.(),
  };
}
