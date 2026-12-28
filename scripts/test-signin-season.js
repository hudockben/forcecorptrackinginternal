// The sign-in page picks its backdrop by date, in the <head> of index.html.
// Runs that script at the season edges and with ?theme= overrides.
//   node scripts/test-signin-season.js
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');

const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
const script = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(m => m[1])
  .find(s => s.includes("get('theme')"));
assert(script, 'season script not found in index.html');

function themeOn(y, m, d, search = '', h = 12) {
  let theme = 'standard';
  vm.runInNewContext(script, {
    URLSearchParams,
    location: { search },
    Date: class { getMonth() { return m - 1; } getDate() { return d; } getFullYear() { return y; } getHours() { return h; } },
    document: { documentElement: { setAttribute: (k, v) => { if (k === 'data-theme') theme = v; } } }
  });
  return theme;
}

const cases = [
  [[2026, 11, 30], 'standard'],
  [[2026, 12, 1], 'christmas'],
  [[2026, 12, 25], 'christmas'],
  [[2026, 12, 26], 'winter'],
  [[2026, 12, 31], 'winter'],
  [[2027, 1, 1], 'winter'],
  [[2027, 2, 28], 'winter'],
  [[2028, 2, 29], 'winter'],
  [[2027, 3, 1], 'standard'],
  [[2027, 7, 4], 'standard'],
  [[2027, 7, 4, '?theme=winter'], 'winter'],
  [[2027, 7, 4, '?theme=christmas'], 'christmas'],
  [[2027, 1, 5, '?theme=standard'], 'standard'],
  [[2027, 1, 5, '?theme=nonsense'], 'winter']
];
for (const [args, want] of cases) assert.strictEqual(themeOn(...args), want, args.join(' '));
console.log(`ok - ${cases.length} sign-in season cases`);
