// On Windows, a working directory with a lowercase drive letter (c:\...) makes Vitest load itself twice
// and find no tests. Start it from the uppercase form.
import { spawnSync } from 'node:child_process';
const cwd = process.cwd().replace(/^[a-z]:/, (d) => d.toUpperCase());
const r = spawnSync(process.execPath, ['node_modules/vitest/vitest.mjs', 'run', ...process.argv.slice(2)], { cwd, stdio: 'inherit' });
process.exit(r.status ?? 1);
