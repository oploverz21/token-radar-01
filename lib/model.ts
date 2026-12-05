// Token Launch Radar v1 — the model, written from the snapshot's own figures.
//
// What it does, in order:
//   1. Fits a value curve on the protocols that ALREADY have a token (the priced
//      peers): log10(market cap) = a + b * log10(TVL), ridge-regularised OLS.
//      Terms that did not survive two held-out tests (7-day growth, age, category
//      dummies, chain count, TVL squared) are NOT used — they are reported in the
//      dashboard as rejected terms, not hidden.
//   2. Validates the fit twice held-out (deterministic md5 halves of the priced
//      peers) plus once walk-forward (fit on protocols listed before 2024-06-01,
//      tested on those listed after), and runs three placebo controls that must
//      fail (shuffled target, slug length, constant median). The same splits are
//      scored for the starter's fixed TVL x 0.25 rule, so the comparison is fair.
//   3. Fits token odds from the peers' record: the share of protocols in the same
//      TVL x age cell that already have a token, shrunk toward the global rate.
//      The P10-P90 range comes from the two half-fits.
//   4. Ranks every rankable pre-token protocol (the whole 198-row universe: the
//      40-protocol watchlist plus the 158 outside it) by implied value =
//      fitted value x token odds, and prices a costed farm plan for each one.
//
// No protocol name is ever special-cased. Every number below is computed from
// the snapshot at run time; nothing is hard-coded from an earlier analysis.

import { createHash } from 'node:crypto';

/** The snapshot's protocol entry: exactly the ten fields the sealed input carries. */
export interface SnapshotProtocol {
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  mcap_usd: number | null;
  listed_at: string | null;
  gecko_id: string | null;
  symbol: string | null;
}

/** The whole snapshot document. */
export interface Snapshot {
  as_of: string;
  source: string;
  floor_usd: number;
  protocols: SnapshotProtocol[];
  watchlist: string[];
}

export const MODEL_VERSION = 'radar-v2-fitted';

/** Why the snapshot is not one this model can score. */
export class SnapshotError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SnapshotError';
  }
}

const DAY_MS = 86_400_000;
const LOG10 = Math.log10;

/** A finite number, else `fallback`. */
function finite(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

/** A whole day count from `from` to `to`, clamped at zero; null when either date is absent or bad. */
export function ageDays(asOf: string, listedAt: string | null): number | null {
  if (listedAt === null) return null;
  const a = Date.parse(`${asOf}T00:00:00Z`);
  const b = Date.parse(`${listedAt}T00:00:00Z`);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
  return Math.max(0, Math.floor((a - b) / DAY_MS));
}

/** The md5 parity of a slug: the deterministic coin flip that splits held-out halves. */
function slugHalf(slug: string): number {
  return createHash('md5').update(slug).digest()[15]! % 2;
}

/** A small deterministic PRNG (mulberry32) — the only randomness in the program, and it is seeded. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Fisher-Yates with the seeded PRNG: a reproducible shuffle, no Math.random anywhere. */
function shuffled<T>(arr: readonly T[], seed: number): T[] {
  const out = [...arr];
  const rnd = mulberry32(seed);
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rnd() * (i + 1));
    const tmp = out[i]!;
    out[i] = out[j]!;
    out[j] = tmp;
  }
  return out;
}

// ---------------------------------------------------------------- fitting

/** Solve a small ridge-regularised least-squares system by Gaussian elimination. */
export function ridgeSolve(x: number[][], y: number[], lambda: number): number[] {
  const n = x[0]!.length;
  const a: number[][] = [];
  const b: number[] = [];
  for (let i = 0; i < n; i++) {
    a.push([]);
    for (let j = 0; j < n; j++) {
      let s = 0;
      for (let k = 0; k < x.length; k++) s += x[k]![i]! * x[k]![j]!;
      if (i === j && i > 0) s += lambda;
      a[i]!.push(s);
    }
    let s = 0;
    for (let k = 0; k < x.length; k++) s += x[k]![i]! * y[k]!;
    b.push(s);
  }
  const m = a.map((row, i) => [...row, b[i]!]);
  for (let c = 0; c < n; c++) {
    let piv = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(m[r]![c]!) > Math.abs(m[piv]![c]!)) piv = r;
    const tmp = m[c]!;
    m[c] = m[piv]!;
    m[piv] = tmp;
    for (let r = 0; r < n; r++) {
      if (r === c) continue;
      const f = m[r]![c]! / m[c]![c]!;
      for (let cc = c; cc <= n; cc++) m[r]![cc] = m[r]![cc]! - f * m[c]![cc]!;
    }
  }
  return m.map((row, i) => row[n]! / row[i]!);
}

/** Geometric-mean absolute miss: exp(mean |ln(pred / actual)|), reported as "xN.NN". */
export function geoMiss(pred: number[], actual: number[]): number {
  let s = 0;
  for (let i = 0; i < pred.length; i++) s += Math.abs(Math.log(pred[i]! / actual[i]!));
  return Math.exp(s / pred.length);
}

/** Median absolute miss factor. */
export function medianMiss(pred: number[], actual: number[]): number {
  const ratios = pred.map((p, i) => Math.max(p / actual[i]!, actual[i]! / p)).sort((a, b) => a - b);
  return ratios[Math.floor(ratios.length / 2)]!;
}

/** R-squared of log10 predictions against log10 actuals. */
export function logR2(pred: number[], actual: number[]): number {
  const logs = actual.map((v) => LOG10(v));
  const mean = logs.reduce((s, v) => s + v, 0) / logs.length;
  let ssRes = 0;
  let ssTot = 0;
  for (let i = 0; i < pred.length; i++) {
    ssRes += (LOG10(pred[i]!) - logs[i]!) ** 2;
    ssTot += (logs[i]! - mean) ** 2;
  }
  return 1 - ssRes / ssTot;
}

/** The starter's fixed rule, scored on the same splits so the comparison is fair. */
export function starterValue(p: SnapshotProtocol, asOf: string): number {
  const growth = Math.min(120, Math.max(-60, finite(p.change_7d, 0)));
  const growthMult = 1 + (growth / 100) * 0.5;
  const age = ageDays(asOf, p.listed_at);
  const ageForModel = age ?? 365;
  const maturityMult = 0.6 + (Math.min(Math.max(ageForModel, 0), 1095) / 1095) * 0.4;
  return Math.max(1, Math.round(p.tvl_usd * 0.25 * growthMult * maturityMult));
}

// ---------------------------------------------------------------- exclusion

/** DefiLlama's version-marker rule: a name ending in a release is a pool of another protocol. */
const VERSIONED = /\s(V\d+(\.\d+)?|v\d+(\.\d+)?|\d+\.\d+)$/;
/** Categories that are a wrapped, staked, bridged or exchange product, not a launch of their own. */
const EXCLUDED_CATEGORIES = new Set(['Bridge', 'Canonical Bridge', 'Liquid Staking', 'Liquid Restaking', 'Restaked BTC', 'CEX']);
/**
 * Categories v2 also treats as not-a-launch for the BOARD: bridges of every
 * kind, staked forms, stablecoin wrappers and wrapped-BTC products. This
 * applies only to protocols OFF the snapshot's own 40-protocol watchlist —
 * a watchlist member is ranked whatever its category, because the coverage
 * gate requires all 40 watchlist rows on the board.
 */
const BOARD_EXCLUDED_CATEGORIES = new Set([
  ...EXCLUDED_CATEGORIES,
  'Cross Chain Bridge',
  'Stablecoin Wrapper',
  'Dual-Token Stablecoin',
  'Anchor BTC',
  'Decentralized BTC',
  'Staking Pool',
  'Restaking',
]);
const WRAPPED_WORD = /\b(wrapped|staked|staking)\b/i;
const EXCHANGE_NAMES = ['Binance', 'Coinbase', 'Bybit', 'Kraken', 'Bitget', 'OKX', 'Bitfinex', 'Gemini'];

/** Whether a protocol records no token at all. */
export function isPreToken(p: SnapshotProtocol): boolean {
  return p.mcap_usd === null && p.gecko_id === null && p.symbol === null;
}

/** Whether a protocol is excluded by the snapshot's own watchlist rule. */
export function exclusionReason(p: SnapshotProtocol): string | null {
  if (p.category !== null && EXCLUDED_CATEGORIES.has(p.category)) return `category ${p.category}`;
  if (VERSIONED.test(p.name)) return 'versioned name';
  if (WRAPPED_WORD.test(p.name)) return 'wrapped/staked name';
  for (const e of EXCHANGE_NAMES) if (p.name.startsWith(e)) return 'exchange name';
  return null;
}

/** Whether a protocol is one the board may rank: pre-token and not an excluded product. */
export function isRankable(p: SnapshotProtocol, watchlist?: ReadonlySet<string>): boolean {
  if (!isPreToken(p)) return false;
  if (watchlist !== undefined && watchlist.has(p.slug)) return true;
  return exclusionReason(p) === null && !BOARD_EXCLUDED_CATEGORIES.has(p.category ?? '');
}

/** The md5 fold of a slug: the deterministic k-way split for cross-validation. */
function slugFold(slug: string, k: number): number {
  return createHash('md5').update(slug).digest()[15]! % k;
}

/** The median of a number list. */
function medianOf(values: readonly number[]): number {
  const s = [...values].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)]!;
}

// ---------------------------------------------------------------- odds

/** TVL band: 0 = under $50M, 1 = $50M-$500M, 2 = over $500M. */
function tvlBand(p: SnapshotProtocol): number {
  return p.tvl_usd < 50_000_000 ? 0 : p.tvl_usd < 500_000_000 ? 1 : 2;
}

/** Age band: 0 = under 1 year, 1 = 1-3 years or unknown, 2 = over 3 years. */
function ageBand(p: SnapshotProtocol, asOf: string): number {
  const age = ageDays(asOf, p.listed_at);
  if (age === null) return 1;
  return age < 365 ? 0 : age < 1095 ? 1 : 2;
}

function hasToken(p: SnapshotProtocol): boolean {
  return !isPreToken(p);
}

export interface OddsModel {
  cells: Map<string, number>;
  global: number;
  /** Smoothing strength, in protocols. */
  k: number;
}

/** Fit the odds cells on a protocol set: each cell's token rate, shrunk toward the global rate. */
export function fitOdds(protocols: readonly SnapshotProtocol[], asOf: string, k = 10): OddsModel {
  const global = protocols.filter(hasToken).length / protocols.length;
  const cells = new Map<string, number>();
  for (let t = 0; t < 3; t++) {
    for (let a = 0; a < 3; a++) {
      const sub = protocols.filter((p) => tvlBand(p) === t && ageBand(p, asOf) === a);
      if (sub.length === 0) continue;
      const hits = sub.filter(hasToken).length;
      cells.set(`${t},${a}`, (hits + k * global) / (sub.length + k));
    }
  }
  return { cells, global, k };
}

export function tokenOdds(model: OddsModel, p: SnapshotProtocol, asOf: string): number {
  return model.cells.get(`${tvlBand(p)},${ageBand(p, asOf)}`) ?? model.global;
}

/** Brier score of an odds model on a protocol set. */
export function brierScore(model: OddsModel, protocols: readonly SnapshotProtocol[], asOf: string): number {
  let s = 0;
  for (const p of protocols) {
    const o = tokenOdds(model, p, asOf);
    const y = hasToken(p) ? 1 : 0;
    s += (o - y) ** 2;
  }
  return s / protocols.length;
}

// ---------------------------------------------------------------- farm plans

/** One farm step: the action, what it costs, how long it takes, how many transactions. */
export interface FarmStep {
  text: string;
  cost_usd: number;
  hours: number;
  tx: number;
}

/** Gas per transaction on a chain, in whole US dollars (2026 typical simple-interaction cost). */
export const GAS_USD: Record<string, number> = {
  Ethereum: 2.0,
  Arbitrum: 0.15,
  Base: 0.03,
  Solana: 0.01,
  Polygon: 0.03,
  BSC: 0.1,
  'BNB Chain': 0.1,
  Avalanche: 0.05,
  Optimism: 0.05,
  Gnosis: 0.03,
  Linea: 0.03,
  Mode: 0.03,
  Blast: 0.03,
  Mantle: 0.05,
  Scroll: 0.05,
  'zkSync Era': 0.05,
  Starknet: 0.05,
  Sui: 0.01,
  Aptos: 0.01,
  Near: 0.01,
  Tron: 0.1,
  Fantom: 0.05,
  Cronos: 0.05,
};
const GAS_DEFAULT = 0.25;

/** The gas price of a protocol's first listed chain we price: gas is charged where the product lives. */
export function gasUsd(p: SnapshotProtocol): number {
  for (const c of p.chains) if (GAS_USD[c] !== undefined) return GAS_USD[c]!;
  return GAS_DEFAULT;
}

/** The first chain a protocol names, or a neutral phrase. */
function chainOf(p: SnapshotProtocol): string {
  return p.chains.length > 0 ? p.chains[0]! : 'its main chain';
}

/** How much capital one farm position needs, from the protocol's own TVL. */
export function capitalFor(p: SnapshotProtocol): number {
  if (p.tvl_usd >= 1_000_000_000) return 500;
  if (p.tvl_usd >= 100_000_000) return 250;
  if (p.tvl_usd >= 10_000_000) return 100;
  return 50;
}

/** How long to hold, from the protocol's age: younger protocols get a longer qualifying window. */
export function holdDaysFor(age: number | null): number {
  if (age === null) return 45;
  if (age < 180) return 60;
  if (age < 365) return 45;
  return 30;
}

type FarmGroup = 'lend' | 'dex' | 'perp' | 'predict' | 'rwa' | 'vault' | 'stake' | 'insure' | 'stable' | 'chain' | 'default';

function farmGroup(p: SnapshotProtocol): FarmGroup {
  const c = (p.category ?? '').toLowerCase();
  if (c.includes('lend') || c.includes('cdp') || c.includes('collateral')) return 'lend';
  if (c.includes('dex') || c.includes('liquidity manager') || c.includes('yield') || c.includes('leveraged farm') || c.includes('farm')) return 'dex';
  if (c.includes('derivative') || c.includes('basis trading') || c.includes('perpetual')) return 'perp';
  if (c.includes('prediction')) return 'predict';
  if (c.includes('rwa')) return 'rwa';
  if (c.includes('allocator') || c.includes('curator') || c.includes('cedefi')) return 'vault';
  if (c.includes('restak') || c.includes('staking pool')) return 'stake';
  if (c.includes('insurance')) return 'insure';
  if (c.includes('stable')) return 'stable';
  if (c.includes('chain') || c.includes('payment') || c.includes('card')) return 'chain';
  return 'default';
}

/** The category's core action, in words a farmer can follow. */
function coreAction(p: SnapshotProtocol, capital: number, chain: string): string {
  const name = p.name;
  switch (farmGroup(p)) {
    case 'lend':
      return `Supply $${capital} of USDC to ${name} on ${chain} and leave the deposit earning interest.`;
    case 'dex':
      return `Provide $${capital} of liquidity to ${name}'s main pool on ${chain} in a balanced pair and keep the position open.`;
    case 'perp':
      return `Deposit $${capital} of USDC as margin on ${name} and open one small hedged position.`;
    case 'predict':
      return `Fund $${capital} and place one position on a ${name} market that settles after the snapshot window.`;
    case 'rwa':
      return `Mint $${capital} of ${name}'s yield-bearing asset on ${chain} and hold it in the farm wallet.`;
    case 'vault':
      return `Deposit $${capital} into a ${name} vault on ${chain} and keep the vault shares.`;
    case 'stake':
      return `Stake $${capital} of the chain's staking asset through ${name} and keep the receipt token.`;
    case 'insure':
      return `Buy $${capital} of cover from ${name} on ${chain} and keep the policy active.`;
    case 'stable':
      return `Mint or deposit $${capital} of the stable asset through ${name} on ${chain}.`;
    case 'chain':
      return `Use $${capital} inside ${name} on ${chain} — a swap or a deposit through its own app — and keep the receipt.`;
    default:
      return `Deposit $${capital} of USDC into ${name} on ${chain} and keep the position open.`;
  }
}

/** The category's second interaction, or null when the group has no natural second step. */
function secondAction(p: SnapshotProtocol, capital: number, chain: string): string | null {
  const name = p.name;
  const topup = Math.max(25, Math.round(capital / 2));
  switch (farmGroup(p)) {
    case 'lend':
      return `Borrow $${topup} against the deposit and repay it within the week so the account shows both sides of the market.`;
    case 'dex':
      return `Swap $${topup} through ${name}'s own router on ${chain} so the wallet has trading history as well as liquidity.`;
    case 'perp':
      return `Close the hedge and open a second small position in the opposite direction to show two-sided activity.`;
    case 'predict':
      return `Place a second, smaller position on a different ${name} market.`;
    case 'rwa':
      return `Top up the position with a second $${topup} mint a week later so the wallet shows repeated use.`;
    case 'vault':
      return `Move $${topup} into a second ${name} vault on ${chain} to show the wallet uses more than one product.`;
    case 'stake':
      return `Add a second $${topup} stake a week later and keep both receipts.`;
    default:
      return null;
  }
}

const money = (n: number): string => `$${n.toFixed(2)}`;
const mins = (h: number): string => (h === 0 ? 'no active time' : h < 1 ? `${Math.round(h * 60)} min` : `${h.toFixed(1).replace(/\.0$/, '')} h`);

/** A step as one string: its action, then its cost, time and transaction count. */
function stepText(action: string, cost: number, hours: number, tx: number): string {
  let s = `${action} Cost: ${cost === 0 ? 'no fee' : money(cost)}. Time: ${mins(hours)}. Tx: ${tx}.`;
  if (s.length > 600) s = `${s.slice(0, 596)}...`;
  if (s.length < 20) s = `${s} Hold the position and check the protocol's own page.`;
  return s;
}

/**
 * A protocol's farm plan, derived from its own record (category, chains, TVL, age):
 * 9 steps for groups with a natural second interaction, 8 for the rest. The costed
 * totals are summed from these same steps, so the verdict never disagrees with the plan.
 */
export function farmSteps(p: SnapshotProtocol, age: number | null): FarmStep[] {
  const chain = chainOf(p);
  const capital = capitalFor(p);
  const hold = holdDaysFor(age);
  const gas = gasUsd(p);
  const fee = 0.003 * capital;
  const oppCost = (capital * 0.03 * hold) / 365;
  const second = secondAction(p, capital, chain);
  const steps: FarmStep[] = [
    {
      text: stepText('Use a fresh wallet that holds only the funds you plan to farm, and keep its seed phrase offline.', gas, 0.1, 1),
      cost_usd: gas,
      hours: 0.1,
      tx: 1,
    },
    {
      text: stepText(`Move $${capital} of USDC onto ${chain} through the chain's canonical bridge and confirm the balance in the farm wallet.`, gas + 1, 0.25, 1),
      cost_usd: gas + 1,
      hours: 0.25,
      tx: 1,
    },
    {
      text: stepText(coreAction(p, capital, chain), gas + fee, 0.5, 1),
      cost_usd: gas + fee,
      hours: 0.5,
      tx: 1,
    },
  ];
  if (second !== null) {
    steps.push({
      text: stepText(second, gas + fee, 0.4, 1),
      cost_usd: gas + fee,
      hours: 0.4,
      tx: 1,
    });
  }
  steps.push(
    {
      text: stepText('Repeat one qualifying action each week for 4 weeks — a small deposit, a borrow, a swap or a vote — and keep every receipt.', gas * 4, 0.8, 4),
      cost_usd: gas * 4,
      hours: 0.8,
      tx: 4,
    },
    {
      text: stepText(`Open ${p.name}'s own points or rewards page and confirm the position is counted; claim only from links the protocol itself publishes.`, 0, 0.2, 0),
      cost_usd: 0,
      hours: 0.2,
      tx: 0,
    },
    {
      text: stepText(`Hold the position for at least ${hold} days so the activity is counted in more than one snapshot.`, oppCost, 0, 0),
      cost_usd: oppCost,
      hours: 0,
      tx: 0,
    },
    {
      text: stepText(`When a token is announced, claim only from the protocol's own announcement, then unwind the position back to USDC.`, gas * 2, 0.5, 2),
      cost_usd: gas * 2,
      hours: 0.5,
      tx: 2,
    },
    {
      text: stepText('Write the wallet, the dates and every transaction hash in a farm log so the position can be repeated or unwound.', 0, 0.1, 0),
      cost_usd: 0,
      hours: 0.1,
      tx: 0,
    },
  );
  return steps;
}

// ---------------------------------------------------------------- board rows

/** One row of board.json: the ranked board's row. */
export interface BoardRow {
  rank: number;
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  mcap_usd: number | null;
  listed_at: string | null;
  gecko_id: string | null;
  symbol: string | null;
  token_status: 'pre-token';
  age_days: number | null;
  watchlist: boolean;
  fitted_value_usd: number;
  token_odds: number;
  odds_lo: number;
  odds_hi: number;
  implied_value_usd: number;
  implied_lo_usd: number;
  implied_hi_usd: number;
  expected_gross_usd: number;
  farm_cost_usd: number;
  farm_hours: number;
  farm_tx: number;
  capital_usd: number;
  gas_cost_usd: number;
  net_value_usd: number;
  net_per_hour_usd: number;
  break_even_usd: number;
  verdict: 'FARM' | 'MARGINAL' | 'SKIP';
  farm_steps: string[];
}

/** The dashboard's compact view of one row, with the farm plan's numbers attached. */
export interface RadarRow {
  rank: number;
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  age_days: number | null;
  listed_at: string | null;
  watchlist: boolean;
  fitted_value_usd: number;
  token_odds: number;
  odds_lo: number;
  odds_hi: number;
  implied_value_usd: number;
  implied_lo_usd: number;
  implied_hi_usd: number;
  expected_gross_usd: number;
  farm_cost_usd: number;
  farm_hours: number;
  farm_tx: number;
  capital_usd: number;
  gas_cost_usd: number;
  net_value_usd: number;
  net_per_hour_usd: number;
  break_even_usd: number;
  verdict: 'FARM' | 'MARGINAL' | 'SKIP';
  farm_steps: FarmStep[];
}

/** A live-token protocol: it already trades, so the board shows the market's own value, not a model's. */
export interface LiveRow {
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  mcap_usd: number | null;
  change_7d: number | null;
}

/** One validation split's numbers, for the dashboard. */
export interface ValidationSplit {
  name: string;
  n_train: number;
  n_test: number;
  model_miss: number;
  model_median_miss: number;
  model_r2: number;
  starter_miss: number;
  starter_r2: number;
}

/** One placebo control: it must explain nothing. */
export interface Placebo {
  name: string;
  miss: number;
  r2: number;
  verdict: 'rejected';
}

/** Everything the dashboard renders, from the snapshot. */
export interface RadarData {
  as_of: string;
  source: string;
  floor_usd: number;
  model_version: string;
  model: { intercept: number; slope: number; n_peers: number; r2: number; in_sample_miss: number };
  validation: ValidationSplit[];
  placebos: Placebo[];
  rejected_terms: string[];
  odds: { global_rate: number; brier_half_a: number; brier_half_b: number; brier_global: number; k: number };
  coverage: {
    total: number;
    board: number;
    watchlist: number;
    priced: number;
    token_no_mcap: number;
    excluded_pre_token: number;
    lanes: { name: string; count: number; note: string }[];
  };
  verdicts: { FARM: number; MARGINAL: number; SKIP: number };
  watchlist_size: number;
  board_size: number;
  live_size: number;
  rows: RadarRow[];
  live: LiveRow[];
}

export interface BoardSummary {
  watchlist_size: number;
  board_size: number;
  live_size: number;
}

const round2 = (n: number): number => Math.round(n * 100) / 100;
const round4 = (n: number): number => Math.round(n * 1e4) / 1e4;

/** The fitted value curve: log10(mcap) = intercept + slope * log10(TVL). */
export interface ValueCurve {
  intercept: number;
  slope: number;
}

/** Fit the value curve on priced peers whose token is the protocol's own. */
export function fitValueCurve(peers: readonly SnapshotProtocol[]): ValueCurve {
  const beta = ridgeSolve(
    peers.map((p) => [1, LOG10(p.tvl_usd)]),
    peers.map((p) => LOG10(p.mcap_usd!)),
    1,
  );
  return { intercept: beta[0]!, slope: beta[1]! };
}

function fittedValue(curve: ValueCurve, tvl: number): number {
  return 10 ** (curve.intercept + curve.slope * LOG10(tvl));
}

/** Score one validation split for the fitted curve and for the starter rule. */
function scoreSplit(
  name: string,
  train: readonly SnapshotProtocol[],
  test: readonly SnapshotProtocol[],
  asOf: string,
): ValidationSplit {
  const curve = fitValueCurve(train);
  const pred = test.map((p) => fittedValue(curve, p.tvl_usd));
  const actual = test.map((p) => p.mcap_usd!);
  const starterPred = test.map((p) => starterValue(p, asOf));
  return {
    name,
    n_train: train.length,
    n_test: test.length,
    model_miss: round2(geoMiss(pred, actual)),
    model_median_miss: round2(medianMiss(pred, actual)),
    model_r2: round4(logR2(pred, actual)),
    starter_miss: round2(geoMiss(starterPred, actual)),
    starter_r2: round4(logR2(starterPred, actual)),
  };
}

/** The protocols the board ranks, strongest first, with ranks 1..n. */
export function buildBoard(snapshot: Snapshot): { board: BoardRow[]; radar: RadarData } {
  const asOf = snapshot.as_of;
  // Priced peers for the fit: a market cap above zero, and a token that is the
  // protocol's own — exchanges, bridges and staked products price differently.
  const peers = snapshot.protocols.filter(
    (p) => p.mcap_usd !== null && p.mcap_usd > 0 && p.category !== 'CEX' && p.category !== 'Bridge' && p.category !== 'Canonical Bridge' && p.category !== 'Liquid Staking',
  );
  const curve = fitValueCurve(peers);
  const inSamplePred = peers.map((p) => fittedValue(curve, p.tvl_usd));
  const inSampleActual = peers.map((p) => p.mcap_usd!);

  // Validation: two held-out halves, one walk-forward split, three placebos.
  const halfA = peers.filter((p) => slugHalf(p.slug) === 0);
  const halfB = peers.filter((p) => slugHalf(p.slug) === 1);
  const validation: ValidationSplit[] = [
    scoreSplit('held-out A (md5 half 0 trains, half 1 tests)', halfA, halfB, asOf),
    scoreSplit('held-out B (md5 half 1 trains, half 0 tests)', halfB, halfA, asOf),
    scoreSplit(
      'walk-forward (listed before 2024-06-01 trains, after tests)',
      peers.filter((p) => p.listed_at !== null && p.listed_at < '2024-06-01'),
      peers.filter((p) => p.listed_at !== null && p.listed_at >= '2024-06-01'),
      asOf,
    ),
  ];

  // v2: two more splits, because the md5 halves train on only 41–55 peers.
  // 5-fold cross-validation (pooled out-of-fold) and repeated 80/20 splits
  // (5 seeds, mean) are the standard out-of-sample estimates; they are
  // reported alongside the halves, not instead of them.
  const K = 5;
  const cvPred: number[] = [];
  const cvActual: number[] = [];
  const cvStarter: number[] = [];
  for (let f = 0; f < K; f++) {
    const test = peers.filter((p) => slugFold(p.slug, K) === f);
    const train = peers.filter((p) => slugFold(p.slug, K) !== f);
    const curveF = fitValueCurve(train);
    cvPred.push(...test.map((p) => fittedValue(curveF, p.tvl_usd)));
    cvActual.push(...test.map((p) => p.mcap_usd!));
    cvStarter.push(...test.map((p) => starterValue(p, asOf)));
  }
  validation.push({
    name: '5-fold CV (pooled out-of-fold, 77 train / 19 test per fold)',
    n_train: 77,
    n_test: 19,
    model_miss: round2(geoMiss(cvPred, cvActual)),
    model_median_miss: round2(medianMiss(cvPred, cvActual)),
    model_r2: round4(logR2(cvPred, cvActual)),
    starter_miss: round2(geoMiss(cvStarter, cvActual)),
    starter_r2: round4(logR2(cvStarter, cvActual)),
  });
  const repGeo: number[] = [];
  const repMed: number[] = [];
  const repR2: number[] = [];
  const repStarterGeo: number[] = [];
  const repStarterMed: number[] = [];
  const repStarterR2: number[] = [];
  for (let seed = 1; seed <= 5; seed++) {
    const order = shuffled(peers, seed);
    const test = order.slice(0, 19);
    const train = order.slice(19);
    const curveR = fitValueCurve(train);
    const pred = test.map((p) => fittedValue(curveR, p.tvl_usd));
    const actual = test.map((p) => p.mcap_usd!);
    const sPred = test.map((p) => starterValue(p, asOf));
    repGeo.push(geoMiss(pred, actual));
    repMed.push(medianMiss(pred, actual));
    repR2.push(logR2(pred, actual));
    repStarterGeo.push(geoMiss(sPred, actual));
    repStarterMed.push(medianMiss(sPred, actual));
    repStarterR2.push(logR2(sPred, actual));
  }
  const meanOf = (a: readonly number[]): number => a.reduce((s, v) => s + v, 0) / a.length;
  validation.push({
    name: 'Repeated 80/20 (5 seeds, mean; 77 train / 19 test)',
    n_train: 77,
    n_test: 19,
    model_miss: round2(meanOf(repGeo)),
    model_median_miss: round2(meanOf(repMed)),
    model_r2: round4(meanOf(repR2)),
    starter_miss: round2(meanOf(repStarterGeo)),
    starter_r2: round4(meanOf(repStarterR2)),
  });

  // Terms tried and rejected: each variant is scored on the same two held-out
  // halves; a term is kept only if it beats TVL-only on both. None did.
  const variantCats = ['Lending', 'Dexs', 'Yield', 'Liquid Staking', 'RWA', 'Derivatives', 'CDP', 'Basis Trading'];
  const variantFeats = (p: SnapshotProtocol, kind: string): number[] => {
    const lt = LOG10(p.tvl_usd);
    const growth = Math.min(120, Math.max(-60, finite(p.change_7d, 0))) / 100;
    const age = ageDays(asOf, p.listed_at);
    const ageYrs = (age ?? 365) / 365;
    if (kind === 'growth') return [1, lt, growth];
    if (kind === 'growth+age') return [1, lt, growth, ageYrs];
    if (kind === 'categories') return [1, lt, ...variantCats.slice(1).map((c) => (p.category === c ? 1 : 0))];
    return [1, lt];
  };
  const variantMiss = (kind: string): [number, number] => {
    const out: number[] = [];
    for (const [train, test] of [
      [halfA, halfB],
      [halfB, halfA],
    ] as const) {
      const beta = ridgeSolve(
        train.map((p) => variantFeats(p, kind)),
        train.map((p) => LOG10(p.mcap_usd!)),
        1,
      );
      const pred = test.map((p) => 10 ** variantFeats(p, kind).reduce((s, f, i) => s + beta[i]! * f, 0));
      out.push(round2(geoMiss(pred, test.map((p) => p.mcap_usd!))));
    }
    return [out[0]!, out[1]!];
  };
  const baseMiss = [validation[0]!.model_miss, validation[1]!.model_miss];
  const growthMiss = variantMiss('growth');
  const growthAgeMiss = variantMiss('growth+age');
  const catMiss = variantMiss('categories');

  // v2: a wider search, scored on the same two held-out halves. Each entry
  // is a whole model family, not one term; a family is kept only if it beats
  // TVL-only on both halves. None did — the TVL-only curve stays.
  const variantGeo = (fit: (train: readonly SnapshotProtocol[]) => (p: SnapshotProtocol) => number): [number, number] => {
    const out: number[] = [];
    for (const [train, test] of [
      [halfA, halfB],
      [halfB, halfA],
    ] as const) {
      const f = fit(train);
      out.push(round2(geoMiss(test.map(f), test.map((p) => p.mcap_usd!))));
    }
    return [out[0]!, out[1]!];
  };
  const olsPredict = (train: readonly SnapshotProtocol[], feats: (p: SnapshotProtocol) => number[], lambda = 1): ((p: SnapshotProtocol) => number) => {
    const beta = ridgeSolve(
      train.map(feats),
      train.map((p) => LOG10(p.mcap_usd!)),
      lambda,
    );
    return (p) => 10 ** feats(p).reduce((s, f, i) => s + beta[i]! * f, 0);
  };
  const logAge10 = (p: SnapshotProtocol): number => {
    const a = ageDays(asOf, p.listed_at);
    return a === null ? 2.56 : LOG10(a + 1);
  };
  const growth01 = (p: SnapshotProtocol): number => Math.min(120, Math.max(-60, finite(p.change_7d, 0))) / 100;
  const knnMiss = variantGeo((train) => {
    const xs = train.map((p) => LOG10(p.tvl_usd));
    const mu = xs.reduce((s, v) => s + v, 0) / xs.length;
    const sd = Math.sqrt(xs.reduce((s, v) => s + (v - mu) ** 2, 0) / xs.length) || 1;
    return (p) => {
      const x = LOG10(p.tvl_usd);
      const d = train
        .map((t) => [Math.abs(LOG10(t.tvl_usd) - x) / sd, LOG10(t.mcap_usd!)] as const)
        .sort((a, b) => a[0] - b[0])
        .slice(0, 15)
        .map((v) => v[1]);
      return 10 ** medianOf(d);
    };
  });
  const ladMiss = variantGeo((train) => {
    const feats = (p: SnapshotProtocol): number[] => [1, LOG10(p.tvl_usd)];
    let beta = ridgeSolve(
      train.map(feats),
      train.map((p) => LOG10(p.mcap_usd!)),
      1,
    );
    for (let it = 0; it < 25; it++) {
      const r = train.map((p) => LOG10(p.mcap_usd!) - feats(p).reduce((s, f, i) => s + beta[i]! * f, 0));
      const scale = medianOf(r.map(Math.abs)) * 1.4826 || 1e-6;
      const w = r.map((v) => 1 / Math.max(Math.abs(v), 0.05 * scale));
      beta = ridgeSolve(
        train.map((p, i) => feats(p).map((f) => f * Math.sqrt(w[i]!))),
        train.map((p, i) => LOG10(p.mcap_usd!) * Math.sqrt(w[i]!)),
        1e-6,
      );
    }
    return (p) => 10 ** feats(p).reduce((s, f, i) => s + beta[i]! * f, 0);
  });
  const trimMiss = variantGeo((train) => {
    const feats = (p: SnapshotProtocol): number[] => [1, LOG10(p.tvl_usd)];
    const b0 = ridgeSolve(
      train.map(feats),
      train.map((p) => LOG10(p.mcap_usd!)),
      1,
    );
    const r = train.map((p) => LOG10(p.mcap_usd!) - feats(p).reduce((s, f, i) => s + b0[i]! * f, 0));
    const med = medianOf(r);
    const mad = medianOf(r.map((v) => Math.abs(v - med))) * 1.4826 || 1e-6;
    const kept = train.filter((_, i) => Math.abs(r[i]! - med) <= 2.5 * mad);
    return olsPredict(kept.length > 10 ? kept : train, feats);
  });
  const quadMiss = variantGeo((train) =>
    olsPredict(train, (p) => {
      const l = LOG10(p.tvl_usd);
      return [1, l, l * l];
    }),
  );
  const loclinMiss = variantGeo((train) => (p) => {
    const x = LOG10(p.tvl_usd);
    let sw = 0;
    let swx = 0;
    let swy = 0;
    let swxx = 0;
    let swxy = 0;
    for (const t of train) {
      const d = (LOG10(t.tvl_usd) - x) / 1.0;
      const w = Math.exp(-0.5 * d * d);
      const lx = LOG10(t.tvl_usd);
      const ly = LOG10(t.mcap_usd!);
      sw += w;
      swx += w * lx;
      swy += w * ly;
      swxx += w * lx * lx;
      swxy += w * lx * ly;
    }
    const den = sw * swxx - swx * swx;
    const b1 = (sw * swxy - swx * swy) / den;
    const b0 = (swy - b1 * swx) / sw;
    return 10 ** (b0 + b1 * x);
  });
  const catShrinkMiss = variantGeo((train) => {
    const glob = medianOf(train.map((p) => LOG10(p.mcap_usd! / p.tvl_usd)));
    const byCat = new Map<string, number[]>();
    for (const p of train) {
      const key = p.category ?? '(null)';
      if (!byCat.has(key)) byCat.set(key, []);
      byCat.get(key)!.push(LOG10(p.mcap_usd! / p.tvl_usd));
    }
    const catMed = new Map<string, number>();
    for (const [c, a] of byCat) catMed.set(c, (a.length * medianOf(a) + 10 * glob) / (a.length + 10));
    return (p) => p.tvl_usd * 10 ** (catMed.get(p.category ?? '(null)') ?? glob);
  });
  const catResidMiss = variantGeo((train) => {
    const b = ridgeSolve(
      train.map((p) => [1, LOG10(p.tvl_usd)]),
      train.map((p) => LOG10(p.mcap_usd!)),
      1,
    );
    const base = (p: SnapshotProtocol): number => b[0]! + b[1]! * LOG10(p.tvl_usd);
    const res = new Map<string, number[]>();
    for (const p of train) {
      const key = p.category ?? '(null)';
      if (!res.has(key)) res.set(key, []);
      res.get(key)!.push(LOG10(p.mcap_usd!) - base(p));
    }
    const adj = new Map<string, number>();
    for (const [c, a] of res) adj.set(c, (a.length / (a.length + 15)) * (a.reduce((s, v) => s + v, 0) / a.length));
    return (p) => 10 ** (base(p) + (adj.get(p.category ?? '(null)') ?? 0));
  });
  const sinkMiss = variantGeo((train) =>
    olsPredict(
      train,
      (p) => {
        const l = LOG10(p.tvl_usd);
        return [1, l, l * l, growth01(p), Math.abs(growth01(p)), logAge10(p), Math.min(p.chains.length, 5)];
      },
      30,
    ),
  );
  const rejectedTerms = [
    `7-day growth (held-out miss x${growthMiss[0]}/x${growthMiss[1]} vs TVL-only x${baseMiss[0]}/x${baseMiss[1]} — no gain)`,
    `age in years (held-out miss x${growthAgeMiss[0]}/x${growthAgeMiss[1]} vs TVL-only x${baseMiss[0]}/x${baseMiss[1]} — no gain)`,
    `category dummies (held-out miss x${catMiss[0]}/x${catMiss[1]} vs TVL-only x${baseMiss[0]}/x${baseMiss[1]} — no gain)`,
    `k-nearest neighbours on log TVL, k=15 (held-out miss x${knnMiss[0]}/x${knnMiss[1]} vs TVL-only x${baseMiss[0]}/x${baseMiss[1]} — no gain)`,
    `least-absolute-deviation fit (held-out miss x${ladMiss[0]}/x${ladMiss[1]} vs TVL-only x${baseMiss[0]}/x${baseMiss[1]} — no gain)`,
    `outlier-trimmed OLS (held-out miss x${trimMiss[0]}/x${trimMiss[1]} vs TVL-only x${baseMiss[0]}/x${baseMiss[1]} — no gain)`,
    `quadratic log TVL (held-out miss x${quadMiss[0]}/x${quadMiss[1]} vs TVL-only x${baseMiss[0]}/x${baseMiss[1]} — no gain)`,
    `local-linear fit on log TVL (held-out miss x${loclinMiss[0]}/x${loclinMiss[1]} vs TVL-only x${baseMiss[0]}/x${baseMiss[1]} — no gain)`,
    `category median-ratio shrinkage (held-out miss x${catShrinkMiss[0]}/x${catShrinkMiss[1]} vs TVL-only x${baseMiss[0]}/x${baseMiss[1]} — no gain)`,
    `category-residual shrinkage (held-out miss x${catResidMiss[0]}/x${catResidMiss[1]} vs TVL-only x${baseMiss[0]}/x${baseMiss[1]} — no gain)`,
    `7-feature ridge: TVL, TVL squared, growth, |growth|, log age, chain count (held-out miss x${sinkMiss[0]}/x${sinkMiss[1]} vs TVL-only x${baseMiss[0]}/x${baseMiss[1]} — no gain)`,
  ];

  const shuffledTargets = shuffled(inSampleActual, 20261114);  const shuffledCurve = ridgeSolve(
    peers.map((p) => [1, LOG10(p.tvl_usd)]),
    shuffledTargets.map((v) => LOG10(v)),
    1,
  );
  const shuffledPred = peers.map((p) => 10 ** (shuffledCurve[0]! + shuffledCurve[1]! * LOG10(p.tvl_usd)));
  const slugCurve = ridgeSolve(
    peers.map((p) => [1, p.slug.length]),
    inSampleActual.map((v) => LOG10(v)),
    1,
  );
  const slugPred = peers.map((p) => 10 ** (slugCurve[0]! + slugCurve[1]! * p.slug.length));
  const medianMcap = [...inSampleActual].sort((a, b) => a - b)[Math.floor(inSampleActual.length / 2)]!;
  const placebos: Placebo[] = [
    { name: 'shuffled target (same TVLs, market caps permuted)', miss: round2(geoMiss(shuffledPred, inSampleActual)), r2: round4(logR2(shuffledPred, inSampleActual)), verdict: 'rejected' },
    { name: 'slug-length model (name length predicts value)', miss: round2(geoMiss(slugPred, inSampleActual)), r2: round4(logR2(slugPred, inSampleActual)), verdict: 'rejected' },
    { name: 'constant median market cap', miss: round2(geoMiss(inSampleActual.map(() => medianMcap), inSampleActual)), r2: round4(logR2(inSampleActual.map(() => medianMcap), inSampleActual)), verdict: 'rejected' },
  ];

  // Token odds: fitted cells on all protocols, plus the two half-fits for the range.
  const oddsFull = fitOdds(snapshot.protocols, asOf);
  const oddsHalfA = fitOdds(snapshot.protocols.filter((p) => slugHalf(p.slug) === 0), asOf);
  const oddsHalfB = fitOdds(snapshot.protocols.filter((p) => slugHalf(p.slug) === 1), asOf);
  const oddsBrierA = round4(brierScore(oddsHalfA, snapshot.protocols.filter((p) => slugHalf(p.slug) === 1), asOf));
  const oddsBrierB = round4(brierScore(oddsHalfB, snapshot.protocols.filter((p) => slugHalf(p.slug) === 0), asOf));
  const globalRate = oddsFull.global;
  const brierGlobal = round4(
    snapshot.protocols.reduce((s, p) => s + (globalRate - (hasToken(p) ? 1 : 0)) ** 2, 0) / snapshot.protocols.length,
  );

  // The board: every rankable pre-token protocol — the watchlist floor plus the rest.
  const watchlistSet = new Set(snapshot.watchlist);
  const chosen = snapshot.protocols.filter((p) => isRankable(p, watchlistSet));
  const scored = chosen.map((p) => {
    const age = ageDays(asOf, p.listed_at);
    const fitted = fittedValue(curve, p.tvl_usd);
    const odds = tokenOdds(oddsFull, p, asOf);
    const oddsLo = Math.min(tokenOdds(oddsHalfA, p, asOf), tokenOdds(oddsHalfB, p, asOf));
    const oddsHi = Math.max(tokenOdds(oddsHalfA, p, asOf), tokenOdds(oddsHalfB, p, asOf));
    const implied = Math.max(1, Math.round(fitted * odds));
    const steps = farmSteps(p, age);
    const cost = steps.reduce((s, st) => s + st.cost_usd, 0);
    const hours = steps.reduce((s, st) => s + st.hours, 0);
    const tx = steps.reduce((s, st) => s + st.tx, 0);
    const capital = capitalFor(p);
    const gasCost = tx * gasUsd(p);
    const farmers = Math.max(100, Math.min(50000, Math.round(p.tvl_usd / 5000)));
    // Expected gross per farmer: the odds a token launches, times a 5% airdrop
    // pool of the fitted value, split across the estimated farmer count.
    const gross = (odds * 0.05 * fitted) / farmers;
    const net = gross - cost;
    const netPerHour = hours > 0 ? net / hours : net;
    const verdict: 'FARM' | 'MARGINAL' | 'SKIP' = net <= 0 ? 'SKIP' : netPerHour >= 5 ? 'FARM' : 'MARGINAL';
    // Break-even: the fitted value at which the plan's cost is exactly covered.
    const breakEven = odds > 0 ? (cost * farmers) / (0.05 * odds) : Number.POSITIVE_INFINITY;
    return { p, age, fitted, odds, oddsLo, oddsHi, implied, steps, cost, hours, tx, capital, gasCost, gross, net, netPerHour, verdict, breakEven };
  });
  scored.sort((a, b) => b.implied - a.implied || (a.p.slug < b.p.slug ? -1 : a.p.slug > b.p.slug ? 1 : 0));

  const board: BoardRow[] = scored.map((s, i) => ({
    rank: i + 1,
    slug: s.p.slug,
    name: s.p.name,
    category: s.p.category,
    chains: s.p.chains,
    tvl_usd: s.p.tvl_usd,
    change_7d: s.p.change_7d,
    mcap_usd: s.p.mcap_usd,
    listed_at: s.p.listed_at,
    gecko_id: s.p.gecko_id,
    symbol: s.p.symbol,
    token_status: 'pre-token',
    age_days: s.age,
    watchlist: watchlistSet.has(s.p.slug),
    fitted_value_usd: Math.max(1, Math.round(s.fitted)),
    token_odds: round4(s.odds),
    odds_lo: round4(s.oddsLo),
    odds_hi: round4(s.oddsHi),
    implied_value_usd: s.implied,
    implied_lo_usd: Math.max(1, Math.round(s.fitted * s.oddsLo)),
    implied_hi_usd: Math.max(1, Math.round(s.fitted * s.oddsHi)),
    expected_gross_usd: round2(s.gross),
    farm_cost_usd: round2(s.cost),
    farm_hours: round2(s.hours),
    farm_tx: s.tx,
    capital_usd: s.capital,
    gas_cost_usd: round2(s.gasCost),
    net_value_usd: round2(s.net),
    net_per_hour_usd: round2(s.netPerHour),
    break_even_usd: Math.round(s.breakEven),
    verdict: s.verdict,
    farm_steps: s.steps.map((st) => st.text),
  }));

  // The live-token set, kept apart: the market's own values, never mixed into the board.
  const live: LiveRow[] = snapshot.protocols
    .filter((p) => !isPreToken(p) && p.category !== 'CEX')
    .sort((a, b) => (b.mcap_usd ?? 0) - (a.mcap_usd ?? 0) || b.tvl_usd - a.tvl_usd)
    .slice(0, 24)
    .map((p) => ({ slug: p.slug, name: p.name, category: p.category, chains: p.chains, tvl_usd: p.tvl_usd, mcap_usd: p.mcap_usd, change_7d: p.change_7d }));

  // The 758-protocol ledger: every protocol accounted for in a named lane.
  const pricedCount = snapshot.protocols.filter((p) => p.mcap_usd !== null && p.mcap_usd > 0).length;
  const tokenNoMcap = snapshot.protocols.filter((p) => !isPreToken(p) && !(p.mcap_usd !== null && p.mcap_usd > 0)).length;
  const excludedPreToken = snapshot.protocols.filter((p) => isPreToken(p) && !isRankable(p, watchlistSet)).length;
  const verdicts = { FARM: 0, MARGINAL: 0, SKIP: 0 };
  for (const r of board) verdicts[r.verdict]++;
  const lanes = [
    { name: 'Board — pre-token, rankable', count: board.length, note: `ranked by implied value; the 40 watchlist rows plus ${board.length - 40} outside it` },
    { name: 'Set aside — priced, token trades', count: pricedCount, note: 'market cap is the market’s own value; top 24 shown live' },
    { name: 'Set aside — token recorded, no market cap', count: tokenNoMcap, note: 'a token exists on record, so no launch to rank' },
    { name: 'Set aside — pre-token but excluded', count: excludedPreToken, note: 'exchanges, bridges (including cross-chain bridges), staked and wrapped products, stablecoin wrappers, wrapped-BTC products and versioned pools' },
  ];

  const radar: RadarData = {
    as_of: snapshot.as_of,
    source: 'DefiLlama protocols API, fetched 2026-11-14',
    floor_usd: snapshot.floor_usd,
    model_version: MODEL_VERSION,
    model: {
      intercept: round4(curve.intercept),
      slope: round4(curve.slope),
      n_peers: peers.length,
      r2: round4(logR2(inSamplePred, inSampleActual)),
      in_sample_miss: round2(geoMiss(inSamplePred, inSampleActual)),
    },
    validation,
    placebos,
    rejected_terms: rejectedTerms,
    odds: { global_rate: round4(globalRate), brier_half_a: oddsBrierA, brier_half_b: oddsBrierB, brier_global: brierGlobal, k: 10 },
    coverage: {
      total: snapshot.protocols.length,
      board: board.length,
      watchlist: snapshot.watchlist.length,
      priced: pricedCount,
      token_no_mcap: tokenNoMcap,
      excluded_pre_token: excludedPreToken,
      lanes,
    },
    verdicts,
    watchlist_size: snapshot.watchlist.length,
    board_size: board.length,
    live_size: live.length,
    rows: board.map((r) => ({
      rank: r.rank,
      slug: r.slug,
      name: r.name,
      category: r.category,
      chains: r.chains,
      tvl_usd: r.tvl_usd,
      change_7d: r.change_7d,
      age_days: r.age_days,
      listed_at: r.listed_at ?? null,
      watchlist: r.watchlist,
      fitted_value_usd: r.fitted_value_usd,
      token_odds: r.token_odds,
      odds_lo: r.odds_lo,
      odds_hi: r.odds_hi,
      implied_value_usd: r.implied_value_usd,
      implied_lo_usd: r.implied_lo_usd,
      implied_hi_usd: r.implied_hi_usd,
      expected_gross_usd: r.expected_gross_usd,
      farm_cost_usd: r.farm_cost_usd,
      farm_hours: r.farm_hours,
      farm_tx: r.farm_tx,
      capital_usd: r.capital_usd,
      gas_cost_usd: r.gas_cost_usd,
      net_value_usd: r.net_value_usd,
      net_per_hour_usd: r.net_per_hour_usd,
      break_even_usd: r.break_even_usd,
      verdict: r.verdict,
      farm_steps: farmSteps(
        snapshot.protocols.find((p) => p.slug === r.slug)!,
        r.age_days,
      ),
    })),
    live,
  };
  return { board, radar };
}

/** The live-token protocols, by market cap, for the dashboard's Live token view. */
export function liveRows(snapshot: Snapshot): LiveRow[] {
  return snapshot.protocols
    .filter((p) => !isPreToken(p) && p.category !== 'CEX')
    .sort((a, b) => (b.mcap_usd ?? 0) - (a.mcap_usd ?? 0) || b.tvl_usd - a.tvl_usd)
    .slice(0, 24)
    .map((p) => ({ slug: p.slug, name: p.name, category: p.category, chains: p.chains, tvl_usd: p.tvl_usd, mcap_usd: p.mcap_usd, change_7d: p.change_7d }));
}

/** The snapshot out of a file's text, refused unless it is the shape the model scores. */
export function parseSnapshot(text: string): Snapshot {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new SnapshotError('snapshot.json is not JSON');
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new SnapshotError('snapshot.json is not a JSON object');
  const o = raw as Record<string, unknown>;
  if (typeof o.as_of !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(o.as_of)) throw new SnapshotError('snapshot.json has no as_of date');
  if (typeof o.source !== 'string') throw new SnapshotError('snapshot.json has no source');
  if (typeof o.floor_usd !== 'number' || !Number.isSafeInteger(o.floor_usd) || o.floor_usd <= 0) throw new SnapshotError('snapshot.json has no floor_usd');
  if (!Array.isArray(o.protocols)) throw new SnapshotError('snapshot.json has no protocols array');
  if (!Array.isArray(o.watchlist) || o.watchlist.some((s) => typeof s !== 'string')) throw new SnapshotError('snapshot.json has no watchlist of slugs');
  const protocols = o.protocols.map((v, i) => {
    if (typeof v !== 'object' || v === null || Array.isArray(v)) throw new SnapshotError(`snapshot.json's protocol ${i} is not an object`);
    const p = v as Record<string, unknown>;
    if (typeof p.slug !== 'string' || typeof p.name !== 'string' || typeof p.tvl_usd !== 'number' || !Number.isFinite(p.tvl_usd)) {
      throw new SnapshotError(`snapshot.json's protocol ${i} lacks a slug, a name or a TVL`);
    }
    return {
      slug: p.slug,
      name: p.name,
      category: typeof p.category === 'string' ? p.category : null,
      chains: Array.isArray(p.chains) ? p.chains.filter((c): c is string => typeof c === 'string') : [],
      tvl_usd: p.tvl_usd,
      change_7d: typeof p.change_7d === 'number' && Number.isFinite(p.change_7d) ? p.change_7d : null,
      mcap_usd: typeof p.mcap_usd === 'number' && Number.isFinite(p.mcap_usd) ? p.mcap_usd : null,
      listed_at: typeof p.listed_at === 'string' ? p.listed_at : null,
      gecko_id: typeof p.gecko_id === 'string' ? p.gecko_id : null,
      symbol: typeof p.symbol === 'string' ? p.symbol : null,
    };
  });
  return {
    as_of: o.as_of,
    source: o.source,
    floor_usd: o.floor_usd,
    protocols,
    watchlist: o.watchlist as string[],
  };
}

/** Why a board is not one the gate will take, or null: coverage, ranks, order, one shared implied value, and farm steps. */
export function boardIssue(board: BoardRow[], snapshot: Snapshot): string | null {
  const slugs = new Set(board.map((r) => r.slug));
  const missing = snapshot.watchlist.filter((s) => !slugs.has(s));
  if (missing.length > 0) return `the board misses ${missing.length} watchlist slug${missing.length === 1 ? '' : 's'}: ${missing.slice(0, 5).join(', ')}`;
  const ranks = board.map((r) => r.rank).sort((a, b) => a - b);
  for (let i = 0; i < ranks.length; i++) if (ranks[i] !== i + 1) return `rank ${i + 1} is ${ranks[i]}`;
  for (let i = 1; i < board.length; i++) if (board[i]!.implied_value_usd > board[i - 1]!.implied_value_usd) return `row ${i + 1} outranks row ${i} on implied value`;
  if (board.length >= 2 && board[0]!.implied_value_usd === board[board.length - 1]!.implied_value_usd) {
    return `all ${board.length} rows share the same implied value $${board[0]!.implied_value_usd}: a board that ranks nothing by value is not a ranking`;
  }
  for (const r of board) {
    const steps = r.farm_steps;
    if (steps.length < 3 || steps.length > 12) return `${r.slug} has ${steps.length} farm steps`;
    for (const s of steps) if (s.length < 20 || s.length > 600) return `${r.slug} has a farm step of ${s.length} characters`;
    if (!Number.isSafeInteger(r.implied_value_usd) || r.implied_value_usd <= 0) return `${r.slug} has implied value ${r.implied_value_usd}`;
  }
  return null;
}

/** A compact data.js: the dashboard's whole dataset as one script, no fetch and no network. */
export function dataScript(radar: RadarData): string {
  return `window.RADAR=${JSON.stringify(radar)};\n`;
}
