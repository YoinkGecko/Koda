import { chromium } from 'playwright';
import fs from 'fs';

(async () => {
  // Stores your login session locally so you don't get blocked by Google's bot detection
  const userDataDir = './gmail_chrome_profile';

  const context = await chromium.launchPersistentContext(userDataDir, {
    headless: false, // Keep false so you can log in on the first run
    args: [
      '--disable-blink-features=AutomationControlled', // Reduces automated browser flags
    ],
  });

  const page = await context.newPage();
  await page.goto('https://mail.google.com/mail/u/0/#inbox');

  console.log('Waiting for Gmail inbox to load (log in manually if prompted)...');

  // Wait until the inbox email rows (tr.zA) appear (gives you 2 minutes to log in on first run)
  await page.waitForSelector('tr.zA', { timeout: 120000 });

  // Give the dynamic attributes a brief moment to finish populating
  await page.waitForTimeout(2000);

  // Extract subjects and FMfcgz... IDs from the visible inbox rows
  const emails = await page.evaluate(() => {
    const rows = document.querySelectorAll('tr.zA');
    const results = [];

    rows.forEach((row) => {
      // Gmail stores the legacy/web thread ID on a span inside the row
      const idElement = row.querySelector('[data-legacy-thread-id]');
      const subjectElement = row.querySelector('span.bog');

      const threadId = idElement ? idElement.getAttribute('data-legacy-thread-id') : null;
      const subject = subjectElement ? subjectElement.innerText.trim() : '(No Subject)';

      if (threadId) {
        results.push({
          id: threadId,
          subject: subject,
          url: `https://mail.google.com/mail/u/0/#inbox/${threadId}`,
        });
      }
    });

    return results;
  });

  console.log(`Extracted ${emails.length} emails:`);
  console.table(emails);

  // Save to JSON
  fs.writeFileSync('gmail_ids.json', JSON.stringify(emails, null, 2));
  console.log('Saved output to gmail_ids.json');

  await context.close();
})();