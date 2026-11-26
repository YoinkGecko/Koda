import { context } from './sharedContext.js';
import fs from 'fs';
import path from 'path';

async function scrapeGmailIds(limit = 25) {
  const page = await context.newPage();

  try {
    await page.goto('https://mail.google.com/mail/u/0/#inbox');

    console.log('Waiting for Gmail inbox to load...');
    await page.waitForSelector('tr.zA', { timeout: 120000 });
    await page.waitForTimeout(400);

    const emails = await page.evaluate((maxItems) => {
      const rows = document.querySelectorAll('tr.zA');
      const results = [];

      for (const row of rows) {
        if (results.length >= maxItems) break;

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
      }

      return results;
    }, limit);

    // Ensure the ./gmail folder exists relative to your project root
    const outputDir = path.resolve('./gmail');
    fs.mkdirSync(outputDir, { recursive: true });

    const outputPath = path.join(outputDir, 'recent_mail_ids.json');
    fs.writeFileSync(outputPath, JSON.stringify(emails, null, 2));
    console.log(`Saved ${emails.length} emails to ${outputPath}`);

    return emails;
  } finally {
    await page.close();
  }
}

// Call the function for the 25 most recent emails
await scrapeGmailIds(25);
await context.close();