// Statistics for the A/B bench (scripts/ab-bench/ab-bench.mjs). Pure
// functions, no Node APIs; checked by test/ab-bench-stats.test.mjs.

export const sorted = (a) => [...a].sort((x, y) => x - y);

// Linear-interpolated quantile of an ascending array.
export function quantile(s, p) {
  if (!s.length) return NaN;
  const i = (s.length - 1) * p;
  const lo = Math.floor(i);
  const hi = Math.ceil(i);
  return s[lo] + (s[hi] - s[lo]) * (i - lo);
}

export function median(a) { return quantile(sorted(a), 0.5); }

export function summary(a) {
  const s = sorted(a);
  const mean = s.reduce((x, y) => x + y, 0) / (s.length || 1);
  return {
    n: s.length, mean, median: quantile(s, 0.5), q1: quantile(s, 0.25), q3: quantile(s, 0.75),
    iqr: quantile(s, 0.75) - quantile(s, 0.25), p95: quantile(s, 0.95), min: s[0], max: s[s.length - 1],
  };
}

// Mulberry32: a small seeded PRNG, so a bootstrap CI is reproducible.
export function mulberry32(seed) {
  let a = seed | 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Bootstrap CI of median(a) / median(b) (the speedup of b over a when a and b
 * are times). Fixed seed, percentile method. Returns [lo, hi].
 */
export function bootstrapRatioCI(a, b, { iters = 5000, seed = 12345, level = 0.95 } = {}) {
  const rnd = mulberry32(seed);
  const pick = (x) => x.map(() => x[Math.floor(rnd() * x.length)]);
  const r = [];
  for (let i = 0; i < iters; i++) r.push(median(pick(a)) / median(pick(b)));
  const s = sorted(r);
  return [quantile(s, (1 - level) / 2), quantile(s, 1 - (1 - level) / 2)];
}

// Complementary error function (Numerical Recipes erfcc, |error| < 1.2e-7).
function erfc(x) {
  const z = Math.abs(x);
  const t = 1 / (1 + 0.5 * z);
  const y = t * Math.exp(-z * z - 1.26551223 + t * (1.00002368 + t * (0.37409196 + t * (0.09678418 + t * (-0.18628288
    + t * (0.27886807 + t * (-1.13520398 + t * (1.48851627 + t * (-0.82215223 + t * 0.17087277)))))))));
  return x >= 0 ? y : 2 - y;
}

/**
 * Two-sided Mann-Whitney U test, normal approximation with tie correction and
 * continuity correction. Returns { U, z, p }.
 */
export function mannWhitney(a, b) {
  const all = a.map((v) => [v, 0]).concat(b.map((v) => [v, 1])).sort((x, y) => x[0] - y[0]);
  const ranks = new Array(all.length);
  let tie = 0;
  for (let i = 0; i < all.length;) {
    let j = i;
    while (j + 1 < all.length && all[j + 1][0] === all[i][0]) j++;
    const r = (i + j) / 2 + 1;
    for (let k = i; k <= j; k++) ranks[k] = r;
    const t = j - i + 1;
    tie += t * t * t - t;
    i = j + 1;
  }
  let r1 = 0;
  all.forEach((x, i) => { if (x[1] === 0) r1 += ranks[i]; });
  const n1 = a.length;
  const n2 = b.length;
  const n = n1 + n2;
  const U = r1 - (n1 * (n1 + 1)) / 2;
  const sd = Math.sqrt(((n1 * n2) / 12) * (n + 1 - tie / (n * (n - 1))));
  const d = U - (n1 * n2) / 2;
  const z = sd ? (d - Math.sign(d) * 0.5) / sd : 0;
  return { U, z, p: Math.min(1, erfc(Math.abs(z) / Math.SQRT2)) };
}

/**
 * Compares run-level times of A (baseline) and B. speedup > 1 means B is
 * faster. significant: the CI excludes 1, p < alpha and |change| >= minChange.
 */
export function compare(a, b, { alpha = 0.05, minChange = 0.03, seed = 12345 } = {}) {
  const speedup = median(a) / median(b);
  const ci = bootstrapRatioCI(a, b, { seed });
  const mw = mannWhitney(a, b);
  const significant = (ci[0] > 1 || ci[1] < 1) && mw.p < alpha && Math.abs(speedup - 1) >= minChange;
  const verdict = !significant ? 'no significant difference' : speedup > 1 ? 'B faster' : 'B slower';
  return { speedup, ci95: ci, mannWhitney: mw, significant, verdict };
}
