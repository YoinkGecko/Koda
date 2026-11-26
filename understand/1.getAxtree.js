import { chromium } from 'playwright';

//const browser = await chromium.launch(); default is headless that is chrome open in background

const browser = await chromium.launch({
  headless: false, // Opens a visible browser window
  channel: 'chrome' // Uses your installed Google Chrome instead of bundled Chromium
});

const page = await browser.newPage();
await page.goto('https://mail.google.com/mail/u/0/#inbox');

// Capture the accessibility tree as clean YAML text
const axTree = await page.locator('body').ariaSnapshot();
console.log(axTree); //typeof axTree is string

page.close();
browser.close();
