//1.getAxtree always open a new session therfore asking for login again and again 
//2.getAxtree created the user profile and now no need to login again and again

import { chromium } from 'playwright';

// 1. Point to a dedicated local folder to store cookies/login state
const userDataDir = './playwright-chrome-profile';

const context = await chromium.launchPersistentContext(userDataDir, {
  headless: false,
  channel: 'chrome',
    chromiumSandbox: true, // Re-enables Chrome's security sandbox and removes the warning
  // Removes the "Chrome is being controlled by automated test software" flag that Google blocks
  //args: ['--disable-blink-features=AutomationControlled']
});

export { context };