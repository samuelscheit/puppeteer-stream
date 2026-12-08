'use strict';

const child_process = require('child_process');
const fs = require('fs');

const getExecutablePath = () => {
  if (process.env.CHROME_BIN) {
    return process.env.CHROME_BIN;
  }

  if (process.platform === 'linux') {
    const candidates = [
      'google-chrome-stable',
      'google-chrome',
      'chromium-browser',
      'chromium',
    ];
    for (const bin of candidates) {
      try {
        const found = child_process
          .execSync(`which ${bin}`, { stdio: ['ignore', 'pipe', 'ignore'] })
          .toString()
          .trim()
          .split('\n')[0];
        if (found) return found;
      } catch {
        // try next candidate
      }
    }
    throw new Error('Chrome/Chromium not found in PATH (set CHROME_BIN)');
  }

  if (process.platform === 'darwin') {
    const candidates = [
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
    ];
    for (const p of candidates) {
      if (fs.existsSync(p)) return p;
    }
    throw new Error('Google Chrome/Chromium not found in /Applications');
  }

  if (process.platform === 'win32') {
    return 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
  }

  throw new Error('Unsupported platform: ' + process.platform);
};

module.exports = { getExecutablePath };
