// npm run data: bring src/_data up to date from the family's Grist document, T4G Candles.
//
// The reading is done by t4g-candles/scripts/export_site.py (a private repo beside this one), which
// only reads Grist and knows the document. This script runs it into a scratch folder, prints every
// difference from the files here, then copies the four files in. Nothing is published: the site
// changes when a pull request with the new files is merged.
//
//   npm run data              write events.json, causes.json, candles.json and saleStats.json
//   npm run data -- --check   only list what would change
//   npm run data -- --pr      write them, run the tests, and open a pull request with the report
//
// --pr starts from a checkout with no changes of its own, puts the four files on a new branch
// (data-<date>-<time>), pushes it, opens the pull request and goes back to the branch it began on.
// It never merges: merging is what publishes.
//
// T4G_CANDLES_DIR names the other repo when it is not at ../t4g-candles. The Grist key and the
// document's id stay there (its .env and data/grist_doc_id); neither belongs in this public repo.
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const FILES = ['events.json', 'causes.json', 'candles.json', 'saleStats.json'];

// A worktree of this repo sits beside the main checkout, so "beside this repo" is tried from both.
export const findCandles = (root, env = process.env) => {
  const tries = [env.T4G_CANDLES_DIR, resolve(root, '../t4g-candles')].filter(Boolean);
  return tries.find((dir) => existsSync(join(dir, 'scripts/export_site.py'))) ?? null;
};

// "data-2026-12-23-1405": one branch per rebuild, named for when it was made.
export const branchName = (now = new Date()) => {
  const two = (n) => String(n).padStart(2, '0');
  return `data-${now.getFullYear()}-${two(now.getMonth() + 1)}-${two(now.getDate())}-${two(now.getHours())}${two(now.getMinutes())}`;
};

export const pullRequestBody = (report) => [
  'New site data from the T4G Candles document, written by `npm run data -- --pr`.',
  '',
  'What changed, as the export reported it:',
  '',
  '```',
  report.trim(),
  '```',
  '',
  'Merging publishes it.',
].join('\n');

const openPullRequest = (root, report) => {
  const run = (cmd, args) => execFileSync(cmd, args, { cwd: root, encoding: 'utf8' }).trim();
  const paths = FILES.map((name) => `src/_data/${name}`);
  if (!run('git', ['status', '--porcelain', '--', ...paths])) return console.log('\nNothing changed, so no pull request.');
  execFileSync('npm', ['test'], { cwd: root, stdio: 'inherit' });
  const from = run('git', ['branch', '--show-current']);
  const branch = branchName();
  run('git', ['switch', '-c', branch]);
  try {
    run('git', ['add', '--', ...paths]);
    run('git', ['commit', '-m', `Site data from Grist, ${branch.slice(5, 15)}`]);
    run('git', ['push', '-u', 'origin', branch]);
    console.log(run('gh', ['pr', 'create', '--title', `Site data from Grist, ${branch.slice(5, 15)}`, '--body', pullRequestBody(report)]));
  } finally {
    if (from) run('git', ['switch', from]);
  }
};

const main = () => {
  const root = realpathSync(resolve(dirname(fileURLToPath(import.meta.url)), '..'));
  const check = process.argv.includes('--check');
  const pr = process.argv.includes('--pr');
  if (pr && execFileSync('git', ['status', '--porcelain'], { cwd: root, encoding: 'utf8' }).trim()) {
    console.error('--pr needs a checkout with no changes of its own. Commit or set aside what is here first.');
    process.exit(1);
  }
  const candles = findCandles(root);
  if (!candles) {
    console.error('Cannot find the t4g-candles repo. Clone it beside this one, or set T4G_CANDLES_DIR.');
    process.exit(1);
  }
  const idFile = join(candles, 'data/grist_doc_id');
  if (!existsSync(idFile)) {
    console.error(`No document id at ${idFile}.`);
    process.exit(1);
  }
  const out = mkdtempSync(join(tmpdir(), 't4g-data-'));
  try {
    // Run from the other repo: its script reads the Grist key from the .env there.
    const report = execFileSync(
      'python3',
      ['-I', join(candles, 'scripts/export_site.py'), readFileSync(idFile, 'utf8').trim(), root, out],
      { cwd: candles, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 },
    );
    process.stdout.write(report);
    if (check) return console.log('\nChecked only: nothing written.');
    for (const name of FILES) copyFileSync(join(out, name), join(root, 'src/_data', name));
    console.log(`\nWrote ${FILES.join(', ')} to src/_data.${pr ? '' : ' Review with git diff, then build.'}`);
    if (pr) openPullRequest(root, report);
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
};

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) main();
