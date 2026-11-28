import dotenv from "dotenv";

dotenv.config({ path: new URL("../.env", import.meta.url) });

const topic = process.env.TOPIC;

if (!topic) {
  throw new Error("Missing TOPIC in .env");
}

async function sendPhoneAlert(message, title = "Node Alert") {
  const res = await fetch(`https://ntfy.sh/${topic}`, {
    method: "POST",
    headers: {
      Title: title,
      Priority: "high",
    },
    body: message,
  });
  if (!res.ok) {
    throw new Error(`ntfy failed with status ${res.status}`);
  }
}

await sendPhoneAlert("Hello kush", "kartikeya auto notification");
console.log("Alert sent");

export {sendPhoneAlert};
