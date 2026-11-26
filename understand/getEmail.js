import { context } from './sharedContext.js';
import fs from 'fs';
import path from 'path';

async function scrapeGmailIds() {
  const page = await context.newPage();

  try {
    await page.goto('https://mail.google.com/mail/u/0/#inbox');

    console.log('Waiting for Gmail inbox to load...');
    await page.waitForSelector('tr.zA', { timeout: 120000 });
    await page.waitForTimeout(400);

    const emails = await page.evaluate(() => {
      const rows = document.querySelectorAll('tr.zA');
      const results = [];

      rows.forEach((row) => {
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

    // Ensure the ./gmail folder exists relative to your project root
    const outputDir = path.resolve('./gmail');
    fs.mkdirSync(outputDir, { recursive: true });

    const outputPath = path.join(outputDir, 'gmail_ids.json');
    fs.writeFileSync(outputPath, JSON.stringify(emails, null, 2));
    console.log(`Saved output to ${outputPath}`);

    return emails;
  } finally {
    await page.close();
  }
}

// Call the function
await scrapeGmailIds();
await context.close();