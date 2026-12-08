import dotenv from "dotenv";
dotenv.config({ path: new URL("../.env", import.meta.url) });

const topic = process.env.LOGS_TOPIC;

if (!topic) {
  throw new Error("Missing TOPIC in .env");
}

async function log(message) {
  const res = await fetch(`https://ntfy.sh/${topic}`, {
    method: "POST",
    headers: {
      Priority: "default",
    },
    body: message,
  });
  if (!res.ok) {
    throw new Error(`ntfy failed with status ${res.status}`);
  }
}

await log("log4");

export { log };
