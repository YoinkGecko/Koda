import { sendPhoneAlert } from "../notify/notify-phone.js";
import {
  getGmailClient,
  searchEmails,
  getFullEmail,
  sendEmail,
} from "./gmailClient.js";

const gmail = await getGmailClient();

const getRecentEmail = async (limit) => {
  const recentEmail = await searchEmails(gmail, {
    query: "in:inbox",
    limit: limit ?? 10,
  });

  return recentEmail;
};

const notifyRecentEmail = async (recentEmail,message, title) => {

  await sendPhoneAlert(message, title,'low');
};

for (const msg of recent) {
  const status = msg.labels?.includes("UNREAD") ? "UNREAD" : "read  ";
  console.log(`  [${status}] | ${msg.date}`);
  console.log(`     From   : ${msg.from}`);
  console.log(`     Subject: ${msg.subject}`);
  console.log(`     Snippet: ${(msg.snippet || "").slice(0, 80)}...`);
  console.log("");
}

if (recent.length > 0) {
  console.log("Full body of the most recent email:");
  const full = await getFullEmail(gmail, recent[0].id);
  console.log("--- text/plain ---");
  console.log((full.textBody || "(no plain-text body)").slice(0, 500));
  console.log("------------------\n");
}

const starred = await searchEmails(gmail, {
  query: "is:starred",
  limit: 10,
});

console.log(`Found ${starred.length} starred message(s):\n`);
for (const msg of starred) {
  console.log(`  [STARRED] ${msg.subject}`);
  console.log(`     From   : ${msg.from}`);
  console.log(`     Date   : ${msg.date}`);
  console.log(`     Labels : ${msg.labels?.join(", ")}`);
  console.log("");
}

console.log("Sending an email...");
const sendResult = await sendEmail(gmail, {
  to: "recipient@example.com", // change this
  subject: "Hello from my Gmail API script",
  text: "This is a plain-text test message sent via the Gmail API.",
  html: `
      <h2>Hello!</h2>
      <p>This is an <b>HTML</b> test message sent via the <i>Gmail API</i>.</p>
      <p>- sent by <code>index.js</code></p>
    `,
});

console.log("Email sent successfully.");
console.log(`   Message ID : ${sendResult.id}`);
console.log(`   Thread ID  : ${sendResult.threadId}`);
console.log(`   Labels     : ${sendResult.labelIds?.join(", ")}\n`);

console.log("Done.");
