import { chromium } from 'playwright';

const browser = await chromium.launch();
const page = await browser.newPage();
await page.goto('https://www.instagram.com');

// Capture the accessibility tree as clean YAML text
const axTree = await page.locator('body').ariaSnapshot();
console.log(axTree);

console.log(chromium)