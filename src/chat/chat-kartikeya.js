import dotenv from "dotenv";
dotenv.config({ path: new URL("../.env", import.meta.url) });

const topic = process.env.CHAT_TOPIC;
if (!topic) {
  throw new Error("Missing TOPIC in .env");
}

async function chat(title,message) {
  const res = await fetch(`https://ntfy.sh/${topic}`, {
    method: "POST",
    headers: {
      Title: title,
      Priority: "default",
    },
    body: message,
  });
  if (!res.ok) {
    throw new Error(`ntfy failed with status ${res.status}`);
  }
}

//await chat("chat1",'title');

export { chat };
