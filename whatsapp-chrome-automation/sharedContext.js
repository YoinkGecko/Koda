import { chromium } from 'playwright';

// Saves session data in ./wa-session so you only scan the QR code once
export const context = await chromium.launchPersistentContext('./wa-session', {
  channel: 'chrome', // Uses your installed Chrome; remove this line to use bundled Chromium
  headless: false,
});