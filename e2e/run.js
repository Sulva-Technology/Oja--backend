// Runs every scenario in order against a running stack. Exit code 1 if any fails or any page throws an uncaught error.
const fs = require('fs');
const path = require('path');
const { launch, ARTIFACTS, pageErrors } = require('./lib');
const { scenarios } = require('./scenarios');

(async () => {
  const only = process.argv[2];
  const env = await launch();
  let failed = 0;
  for (const [i, [name, fn]] of scenarios.entries()) {
    if (only && !String(i + 1).startsWith(only)) continue;
    const started = Date.now();
    console.log(`\n${i + 1}. ${name}`);
    try {
      await fn(env);
      console.log(`  ✓ passed (${((Date.now() - started) / 1000).toFixed(1)}s)`);
    } catch (e) {
      failed++;
      console.log(`  ✗ FAILED: ${String(e.message).split('\n').slice(0, 6).join(' | ')}`);
      for (const ctx of env.browser.contexts()) {
        for (const [n, p] of ctx.pages().entries()) {
          await p.screenshot({ path: path.join(ARTIFACTS, `fail-${i + 1}-${n}.png`) }).catch(() => undefined);
        }
      }
      break; // later scenarios depend on earlier state
    }
  }
  await env.browser.close();
  if (pageErrors.length) {
    failed++;
    console.log('\nUncaught page errors:\n' + pageErrors.map((e) => '  - ' + e).join('\n'));
  }
  console.log(failed ? '\nE2E FAILED' : '\nE2E PASSED');
  process.exit(failed ? 1 : 0);
})();
