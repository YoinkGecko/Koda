import dotenv from "dotenv";
dotenv.config({ path: new URL("../.env", import.meta.url) });

const topic = process.env.APPROVAL_TOPIC;
if (!topic) {
  throw new Error("Missing TOPIC in .env");
}

export async function askPermission(question, title = "Agent Permission", timeoutMs = 120000) {
  const requestId = `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;

  const approveAction = `http, Approve, https://ntfy.sh/${topic}, method=POST, headers.Tags=response, body=${requestId}:approved, clear=true`;
  const denyAction = `http, Deny, https://ntfy.sh/${topic}, method=POST, headers.Tags=response, body=${requestId}:denied, clear=true`;

  const postRes = await fetch(`https://ntfy.sh/${topic}`, {
    method: "POST",
    headers: {
      Title: title,
      Priority: "high",
      Actions: `${approveAction}; ${denyAction}`,
    },
    body: `${question} [${requestId}]`,
  });

  if (!postRes.ok) {
    throw new Error(`Failed to send permission prompt: ${postRes.status}`);
  }

  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    const res = await fetch(`https://ntfy.sh/${topic}/json?since=30s&poll=1`);
    if (res.ok) {
      const raw = await res.text();
      for (const line of raw.trim().split("\n")) {
        if (!line) continue;
        const msg = JSON.parse(line);
        if (msg.event === "message" && typeof msg.message === "string") {
          const [id, decision] = msg.message.trim().split(":");
          if (id === requestId && (decision === "approved" || decision === "denied")) {
            return decision === "approved";
          }
        }
      }
    }

    await new Promise((resolve) => setTimeout(resolve, 1500));
  }

  return false; // Safe default if no tap arrives before timeout
}

// Quick test
const approved = await askPermission("Run cleanup script on project folder?");
console.log("User decision:", approved ? "APPROVED" : "DENIED / TIMEOUT");