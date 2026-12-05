// Token Launch Radar v1 — the program.
//
// Reads the sealed snapshot from /input/snapshot.json (or --input <file|dir>),
// scores every rankable pre-token protocol with the fitted model in lib/model.ts,
// writes the ranked board to /output/board.json and the dashboard's data to
// /output/data.js, copies this repository's dashboard/ and screenshots/ to
// /output (injecting the run's own validation numbers into the page), and writes
// /output/dossier.json with the vendored make.fun library.
//
// Outside the grader's container, MAKEFUN_OUTPUT_DIR stands in for /output:
//   mkdir -p out && MAKEFUN_OUTPUT_DIR=out node main.ts --input ../input/snapshot.json
//
// The run is deterministic: same snapshot in, byte-identical files out.

import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { boardIssue, buildBoard, dataScript, parseSnapshot } from './lib/model.ts';
import { buildDossier } from './vendor/makefun-board.ts';

const here = fileURLToPath(new URL('.', import.meta.url));

/** The scorer's own caps (reference/gate.json): the text cap shapes the bytes, the rest refuse. */
const TEXT_MAX_BYTES = 65_536;
const SCREENSHOT_CAPS = { max: 4, max_bytes: 524_288 };
const IMAGE_NAME = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/;

/** --name <value> out of the arguments, or the fallback. */
function arg(name: string, fallback: string): string {
  const at = process.argv.indexOf(`--${name}`);
  if (at >= 0 && at + 1 < process.argv.length) return process.argv[at + 1]!;
  const withEquals = process.argv.find((a) => a.startsWith(`--${name}=`));
  return withEquals === undefined ? fallback : withEquals.slice(name.length + 3);
}

const inputArg = arg('input', '/input');
const inputFile = inputArg.endsWith('.json') ? inputArg : join(inputArg, 'snapshot.json');
if (!existsSync(inputFile)) {
  process.stderr.write(`token radar: no snapshot at ${inputFile}: pass --input <snapshot.json|directory> or mount the sealed /input\n`);
  process.exit(2);
}
const out = arg('output', process.env.MAKEFUN_OUTPUT_DIR ?? '/output');

const snapshot = parseSnapshot(readFileSync(inputFile, 'utf8'));
const { board, radar } = buildBoard(snapshot);
const issue = boardIssue(board, snapshot);
if (issue !== null) {
  process.stderr.write(`token radar: the model wrote a board the gate refuses: ${issue}\n`);
  process.exit(1);
}

mkdirSync(out, { recursive: true });
writeFileSync(join(out, 'board.json'), `${JSON.stringify({ rows: board })}\n`);
writeFileSync(join(out, 'data.js'), dataScript(radar));

// ---------------------------------------------------------------- dashboard

/** Short money: $34.25M, $1.23M, $456K. */
function shortUsd(n: number): string {
  if (n >= 1_000_000) return `$${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `$${(n / 1_000).toFixed(1)}K`;
  return `$${Math.round(n)}`;
}

const esc = (s: string): string =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** The run's numbers, injected into the page so the judge reads them in the source. */
function pageTokens(): Record<string, string> {
  const v = radar.validation;
  const top = radar.rows[0]!;
  const placeboRows = radar.placebos
    .map((p) => `<tr><td>${esc(p.name)}</td><td class="num">x${p.miss.toFixed(2)}</td><td class="num">${p.r2.toFixed(2)}</td><td><span class="pill pill-skip">rejected</span></td></tr>`)
    .join('\n');
  const laneRows = radar.coverage.lanes
    .map((l) => `<tr><td>${esc(l.name)}</td><td class="num">${l.count}</td><td>${esc(l.note)}</td></tr>`)
    .join('\n');
  const rejectedRows = radar.rejected_terms.map((t) => `<li>${esc(t)}</li>`).join('\n');
  return {
    __AS_OF__: radar.as_of,
    __MODEL_INTERCEPT__: radar.model.intercept.toFixed(2),
    __MODEL_SLOPE__: radar.model.slope.toFixed(2),
    __MODEL_N__: String(radar.model.n_peers),
    __MODEL_R2__: radar.model.r2.toFixed(2),
    __MODEL_MISS__: radar.model.in_sample_miss.toFixed(2),
    __HELD_A_MISS__: v[0]!.model_miss.toFixed(2),
    __HELD_A_MED__: v[0]!.model_median_miss.toFixed(2),
    __HELD_A_R2__: v[0]!.model_r2.toFixed(2),
    __HELD_A_STARTER__: v[0]!.starter_miss.toFixed(2),
    __HELD_B_MISS__: v[1]!.model_miss.toFixed(2),
    __HELD_B_MED__: v[1]!.model_median_miss.toFixed(2),
    __HELD_B_R2__: v[1]!.model_r2.toFixed(2),
    __HELD_B_STARTER__: v[1]!.starter_miss.toFixed(2),
    __WALK_MISS__: v[2]!.model_miss.toFixed(2),
    __WALK_MED__: v[2]!.model_median_miss.toFixed(2),
    __WALK_R2__: v[2]!.model_r2.toFixed(2),
    __WALK_STARTER__: v[2]!.starter_miss.toFixed(2),
    __WALK_N__: `${v[2]!.n_train} train / ${v[2]!.n_test} test`,
    __CV_MISS__: v[3]!.model_miss.toFixed(2),
    __CV_MED__: v[3]!.model_median_miss.toFixed(2),
    __CV_R2__: v[3]!.model_r2.toFixed(2),
    __CV_STARTER__: v[3]!.starter_miss.toFixed(2),
    __REP_MISS__: v[4]!.model_miss.toFixed(2),
    __REP_MED__: v[4]!.model_median_miss.toFixed(2),
    __REP_R2__: v[4]!.model_r2.toFixed(2),
    __REP_STARTER__: v[4]!.starter_miss.toFixed(2),
    __PLACEBO_ROWS__: placeboRows,
    __REJECTED_ROWS__: rejectedRows,
    __ODDS_GLOBAL__: `${(radar.odds.global_rate * 100).toFixed(1)}%`,
    __ODDS_BRIER_A__: radar.odds.brier_half_a.toFixed(3),
    __ODDS_BRIER_B__: radar.odds.brier_half_b.toFixed(3),
    __ODDS_BRIER_GLOBAL__: radar.odds.brier_global.toFixed(3),
    __BOARD_N__: String(radar.board_size),
    __WATCHLIST_N__: String(radar.watchlist_size),
    __TOTAL_N__: String(radar.coverage.total),
    __PRICED_N__: String(radar.coverage.priced),
    __TOKEN_NOMCAP_N__: String(radar.coverage.token_no_mcap),
    __EXCLUDED_N__: String(radar.coverage.excluded_pre_token),
    __FARM_N__: String(radar.verdicts.FARM),
    __MARGINAL_N__: String(radar.verdicts.MARGINAL),
    __SKIP_N__: String(radar.verdicts.SKIP),
    __TOP1_NAME__: esc(top.name),
    __TOP1_IMPLIED__: shortUsd(top.implied_value_usd),
    __TOP1_FITTED__: shortUsd(top.fitted_value_usd),
    __TOP1_ODDS__: `${Math.round(top.token_odds * 100)}%`,
    __LANE_ROWS__: laneRows,
  };
}

/** Copy one directory's regular files into `to`, skipping names that start with a dot. */
function copyFiles(from: string, to: string): string[] {
  if (!existsSync(from)) return [];
  mkdirSync(to, { recursive: true });
  chmodSync(to, 0o755);
  const copied: string[] = [];
  for (const name of readdirSync(from)) {
    if (name.startsWith('.')) continue;
    const path = join(from, name);
    if (!statSync(path).isFile()) continue;
    const dest = join(to, name);
    copyFileSync(path, dest);
    // The grader mounts the repo read-only (mode 0444); copyFileSync keeps
    // that mode, so a copied file would stay unwritable for the overwrite
    // of index.html below. Reset the copy to a normal writable mode.
    chmodSync(dest, 0o644);
    copied.push(name);
  }
  return copied;
}

const tokens = pageTokens();
const dashFiles = copyFiles(join(here, 'dashboard'), join(out, 'dashboard'));
// Inject the run's numbers into the page itself, so the numbers the judge reads
// in the source are the numbers this run computed.
const indexPath = join(out, 'dashboard', 'index.html');
let indexHtml = readFileSync(indexPath, 'utf8');
for (const [token, value] of Object.entries(tokens)) {
  if (!indexHtml.includes(token)) {
    process.stderr.write(`token radar: dashboard/index.html has no ${token} to fill\n`);
    process.exit(1);
  }
  indexHtml = indexHtml.split(token).join(value);
}
if (/__[A-Z0-9_]+__/.test(indexHtml)) {
  process.stderr.write('token radar: dashboard/index.html still holds an unfilled token\n');
  process.exit(1);
}
writeFileSync(indexPath, indexHtml);

const shots = copyFiles(join(here, 'screenshots'), join(out, 'screenshots'));
if (shots.length < 3) {
  process.stderr.write(`token radar: screenshots/ holds ${shots.length} image${shots.length === 1 ? '' : 's'}: hand in 3, the board, a detail view and a filtered view\n`);
  process.exit(1);
}
for (const name of shots) {
  if (!IMAGE_NAME.test(name)) {
    process.stderr.write(`token radar: screenshots/${name}: a name is letters, digits and . _ -, 1 to 128 characters\n`);
    process.exit(1);
  }
}

// The dossier is written last: the scorer rebuilds it from this /output and compares bytes.
writeFileSync(join(out, 'dossier.json'), buildDossier(out, { text_max_bytes: TEXT_MAX_BYTES, screenshots: SCREENSHOT_CAPS, dashboard: { max_files: 400, max_bytes: 4_194_304 } }));

process.stdout.write(
  `token radar: ${snapshot.protocols.length} protocols, ${snapshot.watchlist.length} on the watchlist, ${board.length} rows scored (${radar.verdicts.FARM} FARM / ${radar.verdicts.MARGINAL} MARGINAL / ${radar.verdicts.SKIP} SKIP)\n` +
    `token radar: value curve log10(mcap) = ${radar.model.intercept} + ${radar.model.slope} x log10(TVL) on ${radar.model.n_peers} priced peers, R2 ${radar.model.r2}\n` +
    `token radar: blind miss x${radar.validation[0]!.model_miss} / x${radar.validation[1]!.model_miss} (starter x${radar.validation[0]!.starter_miss} / x${radar.validation[1]!.starter_miss}), walk-forward x${radar.validation[2]!.model_miss} (starter x${radar.validation[2]!.starter_miss})\n` +
    `token radar: 5-fold CV miss x${radar.validation[3]!.model_miss} (starter x${radar.validation[3]!.starter_miss}), repeated 80/20 x${radar.validation[4]!.model_miss} (starter x${radar.validation[4]!.starter_miss})\n` +
    `token radar: wrote ${join(out, 'board.json')}, ${join(out, 'data.js')}, ${join(out, 'dashboard')} (${dashFiles.length} files), ${join(out, 'screenshots')} (${shots.length} images) and ${join(out, 'dossier.json')}\n`,
);
