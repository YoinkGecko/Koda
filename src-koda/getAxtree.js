import {context} from './sharedContext.js';
const page = context.pages()[0] || await context.newPage();
await page.goto('https://mail.google.com/mail/u/0/#inbox');

// Wait for the inbox list to load (or pause on the first run so you can log in manually)
//await page.pause(); 

await page.waitForSelector('div[role="main"]');
const axTree = await page.locator('body').ariaSnapshot({ mode: 'ai' });
console.log(axTree);

await context.close();