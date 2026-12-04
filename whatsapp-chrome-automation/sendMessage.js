import { context } from './sharedContext.js';

const PHONE_NUMBER = '919920621584';
const MESSAGE_TEXT = 'Hello! Sending this to the top search result.';

const page = context.pages()[0] || await context.newPage();

// 1. Open the direct chat URL (works for both saved and unsaved numbers)
const url = `https://web.whatsapp.com/send?phone=${PHONE_NUMBER}&text=${encodeURIComponent(MESSAGE_TEXT)}`;
await page.goto(url);

// 2. Wait for the active chat compose box inside #main to mount
await page.waitForSelector('#main', { timeout: 120000 });
const messageBox = page.locator('#main').getByRole('textbox').last();
await messageBox.waitFor({ state: 'visible', timeout: 30000 });

// 3. Give WhatsApp a moment to populate the pre-filled text, then press Enter
await page.waitForTimeout(1000);
await messageBox.press('Enter');

// 4. Wait briefly so the message packet dispatches before closing
await page.waitForTimeout(1500);
console.log(`Message sent to ${PHONE_NUMBER}`);

await context.close();