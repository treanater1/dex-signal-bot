const { supabase } = require("./supabase");
const { isEligibleForPerformanceAnalysis } = require("./signalDataQuality");
const { DEAD_OUTCOME_STATUSES } = require("./outcomeStatus");

const TIMEFRAMES = ["5m", "15m", "30m", "1h", "3h", "6h", "12h", "24h"];

const MIN_SAMPLE = 20;
const ELITE_SIGNAL_COUNT = 50;
const MIN_ELITE_SAMPLE = 20;
const PAGE_SIZE = 1000;
const CALIBRATION_MIN_SAMPLE = 50;
const CALIBRATION_MIN_CLASS_SAMPLE = 10;
const CALIBRATION_BIN_COUNT = 5;
const CALIBRATION_SMOOTHING = 8;
const CALIBRATION_TARGET = "max_change_50_first_24h";
const CALIBRATION_WINDOW_MS = 24 * 60 * 60 * 1000;

/**
 * --------------------------------------------------
 * NUMBER HELPER
 * --------------------------------------------------
 *
 * null / undefined / boş değerleri 0 yapmaz.
 * Gerçek sayıysa Number'a çevirir.
 */
function toNumberOrNull(value) {
  if (value === null || value === undefined || value === "") {
    return null;
  }

  const number = Number(value);

  return Number.isFinite(number) ? number : null;
}

/**
 * --------------------------------------------------
 * BASIC STATISTICS
 * --------------------------------------------------
 */

function median(values) {
  const numbers = values
    .filter((v) => v !== null && v !== undefined && Number.isFinite(Number(v)))
    .map(Number)
    .sort((a, b) => a - b);

  if (numbers.length === 0) {
    return null;
  }

  const middle = Math.floor(numbers.length / 2);

  if (numbers.length % 2 === 0) {
    return (numbers[middle - 1] + numbers[middle]) / 2;
  }

  return numbers[middle];
}

function percentile(values, p) {
  const numbers = values
    .filter((v) => v !== null && v !== undefined && Number.isFinite(Number(v)))
    .map(Number)
    .sort((a, b) => a - b);

  if (numbers.length === 0) {
    return null;
  }

  const index = (numbers.length - 1) * p;

  const lower = Math.floor(index);
  const upper = Math.ceil(index);

  if (lower === upper) {
    return numbers[lower];
  }

  return numbers[lower] + (numbers[upper] - numbers[lower]) * (index - lower);
}

/**
 * --------------------------------------------------
 * LOAD HISTORICAL DATA
 * --------------------------------------------------
 */

async function fetchAllRows(table, fields) {
  const rows = [];
  let from = 0;

  while (true) {
    const { data, error } = await supabase
      .from(table)
      .select(fields)
      .range(from, from + PAGE_SIZE - 1);

    if (error) {
      throw new Error(`${table} query error: ${error.message}`);
    }

    const page = data || [];
    rows.push(...page);

    if (page.length < PAGE_SIZE) {
      return rows;
    }

    from += PAGE_SIZE;
  }
}

async function loadHistoricalData() {
  const signals = await fetchAllRows(
    "signals",
    `
      id,
      chain_id,
      market_cap,
      liquidity_usd,
      volume_5m,
      volume_1h,
      pair_age_at_payment_minutes,
      buys_5m,
      sells_5m,
      max_change_percent,
      detected_at,
      payment_to_detection_minutes
    `,
  );

  const outcomes = await fetchAllRows(
    "signal_outcomes",
    `
      signal_id,
      timeframe,
      market_cap,
      outcome_status
    `,
  );

  const eligibleSignals = signals.filter(isEligibleForPerformanceAnalysis);
  const signalMap = new Map(eligibleSignals.map((signal) => [signal.id, signal]));

  const outcomeRows = outcomes
    .map((outcome) => {
      const signal = signalMap.get(outcome.signal_id);

      if (!signal) {
        return null;
      }

      return {
        signalId: signal.id,

        timeframe: outcome.timeframe,

        chainId: signal.chain_id,

        marketCap: toNumberOrNull(signal.market_cap),

        liquidity: toNumberOrNull(signal.liquidity_usd),

        volume5m: toNumberOrNull(signal.volume_5m),

        volume1h: toNumberOrNull(signal.volume_1h),

        pairAge: toNumberOrNull(signal.pair_age_at_payment_minutes),

        buys5m: toNumberOrNull(signal.buys_5m),

        sells5m: toNumberOrNull(signal.sells_5m),

        // Rug/delist olan token analizden düşmez; değeri sıfır (-100%) sayılır.
        outcomeMarketCap: DEAD_OUTCOME_STATUSES.has(outcome.outcome_status)
          ? 0
          : toNumberOrNull(outcome.market_cap),
      };
    })
    .filter(
      (row) =>
        row &&
        Number.isFinite(row.outcomeMarketCap) &&
        row.outcomeMarketCap >= 0,
    );

  const signalRows = eligibleSignals
    .map((signal) => ({
      signalId: signal.id,
      chainId: signal.chain_id,
      marketCap: toNumberOrNull(signal.market_cap),
      liquidity: toNumberOrNull(signal.liquidity_usd),
      volume5m: toNumberOrNull(signal.volume_5m),
      volume1h: toNumberOrNull(signal.volume_1h),
      pairAge: toNumberOrNull(signal.pair_age_at_payment_minutes),
      buys5m: toNumberOrNull(signal.buys_5m),
      sells5m: toNumberOrNull(signal.sells_5m),
      maxChangePercent: toNumberOrNull(signal.max_change_percent),
      detectedAt: signal.detected_at,
    }))
    .filter(
      (row) =>
        row.maxChangePercent !== null &&
        Number.isFinite(new Date(row.detectedAt).getTime()) &&
        Date.now() - new Date(row.detectedAt).getTime() >= CALIBRATION_WINDOW_MS,
    );

  return {
    outcomeRows,
    signalRows,
    totalSignals: signals.length,
    excludedSignals: signals.length - eligibleSignals.length,
  };
}

/**
 * --------------------------------------------------
 * FEATURE STATISTICS
 * --------------------------------------------------
 */

function calculateFeatureStats(rows, feature) {
  const values = rows
    .map((row) => row[feature])
    .filter((value) => Number.isFinite(value));

  if (values.length === 0) {
    return null;
  }

  return {
    sample: values.length,

    median: median(values),

    p25: percentile(values, 0.25),

    p50: percentile(values, 0.5),

    p75: percentile(values, 0.75),

    p90: percentile(values, 0.9),
  };
}

/**
 * --------------------------------------------------
 * SUCCESS STATISTICS
 * --------------------------------------------------
 */

function calculateSuccessStats(rows) {
  let validSample = 0;

  let win20 = 0;
  let win50 = 0;
  let twoX = 0;

  for (const row of rows) {
    if (
      !Number.isFinite(row.marketCap) ||
      !Number.isFinite(row.outcomeMarketCap) ||
      row.marketCap <= 0
    ) {
      continue;
    }

    validSample++;

    const change =
      ((row.outcomeMarketCap - row.marketCap) / row.marketCap) * 100;

    if (change >= 20) {
      win20++;
    }

    if (change >= 50) {
      win50++;
    }

    if (change >= 100) {
      twoX++;
    }
  }

  if (validSample === 0) {
    return {
      sample: 0,
      win20Rate: 0,
      win50Rate: 0,
      twoXRate: 0,
    };
  }

  return {
    sample: validSample,

    win20Rate: win20 / validSample,

    win50Rate: win50 / validSample,

    twoXRate: twoX / validSample,
  };
}

/**
 * --------------------------------------------------
 * SUCCESS FILTER
 * --------------------------------------------------
 */

function getSuccessfulRows(rows, threshold) {
  return rows.filter((row) => {
    if (
      !Number.isFinite(row.marketCap) ||
      !Number.isFinite(row.outcomeMarketCap) ||
      row.marketCap <= 0
    ) {
      return false;
    }

    const change =
      ((row.outcomeMarketCap - row.marketCap) / row.marketCap) * 100;

    return change >= threshold;
  });
}

/**
 * --------------------------------------------------
 * FEATURE PROFILE
 * --------------------------------------------------
 */

function buildFeatureProfile(rows) {
  return {
    pairAge: calculateFeatureStats(rows, "pairAge"),

    liquidity: calculateFeatureStats(rows, "liquidity"),

    marketCap: calculateFeatureStats(rows, "marketCap"),

    volume5m: calculateFeatureStats(rows, "volume5m"),

    volume1h: calculateFeatureStats(rows, "volume1h"),

    buys5m: calculateFeatureStats(rows, "buys5m"),

    sells5m: calculateFeatureStats(rows, "sells5m"),
  };
}

// Adaptive v2: bir değerin kazanan percentile'ına yakınlığını değil,
// doğrudan bulunduğu aralıktaki gerçek +50% başarı oranını öğrenir.
function buildWinRateFeature(rows, feature, baseWinRate) {
  const validRows = rows
    .filter((row) => Number.isFinite(row[feature]))
    .sort((left, right) => left[feature] - right[feature]);

  if (validRows.length === 0) return null;

  const values = validRows.map((row) => row[feature]);
  const boundaries = [];
  for (let index = 1; index < CALIBRATION_BIN_COUNT; index++) {
    boundaries.push(percentile(values, index / CALIBRATION_BIN_COUNT));
  }

  const bins = Array.from({ length: CALIBRATION_BIN_COUNT }, () => ({
    sample: 0,
    wins: 0,
  }));

  for (const row of validRows) {
    let binIndex = boundaries.findIndex((boundary) => row[feature] <= boundary);
    if (binIndex === -1) binIndex = CALIBRATION_BIN_COUNT - 1;
    bins[binIndex].sample++;
    if (row.maxChangePercent >= 50) bins[binIndex].wins++;
  }

  const calibratedBins = bins.map((bin, index) => ({
    index,
    min: index === 0 ? null : boundaries[index - 1],
    max: index === boundaries.length ? null : boundaries[index],
    sample: bin.sample,
    wins: bin.wins,
    winRate:
      (bin.wins + baseWinRate * CALIBRATION_SMOOTHING) /
      (bin.sample + CALIBRATION_SMOOTHING),
  }));

  const separation = calibratedBins.reduce(
    (max, bin) => Math.max(max, Math.abs(bin.winRate - baseWinRate)),
    0,
  );

  return {
    sample: validRows.length,
    boundaries,
    bins: calibratedBins,
    separation,
    importance: Math.max(
      0.02,
      separation * Math.min(1, validRows.length / CALIBRATION_MIN_SAMPLE),
    ),
  };
}

function buildChainCalibration(rows) {
  const sample = rows.length;
  const wins = rows.filter((row) => row.maxChangePercent >= 50).length;
  const losses = sample - wins;
  const baseWinRate = sample > 0 ? wins / sample : 0;
  const features = {};

  for (const feature of [
    "pairAge",
    "marketCap",
    "liquidity",
    "volume5m",
    "volume1h",
    "buys5m",
    "sells5m",
  ]) {
    features[feature] = buildWinRateFeature(rows, feature, baseWinRate);
  }

  return {
    target: CALIBRATION_TARGET,
    sample,
    wins,
    losses,
    baseWinRate,
    reliable:
      sample >= CALIBRATION_MIN_SAMPLE &&
      wins >= CALIBRATION_MIN_CLASS_SAMPLE &&
      losses >= CALIBRATION_MIN_CLASS_SAMPLE,
    features,
  };
}

function buildMaxChangeProfile(rows) {
  const successfulRows = rows.filter((row) => row.maxChangePercent >= 50);

  return {
    sample: rows.length,
    successfulSample: successfulRows.length,
    reliable: rows.length >= MIN_SAMPLE && successfulRows.length >= 10,
    baseline: {
      sample: rows.length,
      features: buildFeatureProfile(rows),
    },
    win50: {
      sample: successfulRows.length,
      features: buildFeatureProfile(successfulRows),
    },
  };
}

// Leaderboard'ın en yüksek performanslı tokenleriyle aynı ölçümü kullanır,
// ancak bu profil Telegram görünümünden bağımsız olarak Adaptive Score için
// üretilir. Peak değeri, sinyalden sonraki ilk 24 saatlik gözlemden gelir.
function buildEliteSignalProfile(rows) {
  const rankedRows = [...rows].sort(
    (left, right) => right.maxChangePercent - left.maxChangePercent,
  );
  const eliteRows = rankedRows.slice(0, ELITE_SIGNAL_COUNT);
  const cutoffRow = eliteRows[eliteRows.length - 1];

  return {
    sample: rows.length,
    eliteSample: eliteRows.length,
    targetSize: ELITE_SIGNAL_COUNT,
    reliable:
      rows.length >= ELITE_SIGNAL_COUNT &&
      eliteRows.length >= MIN_ELITE_SAMPLE &&
      Number(cutoffRow?.maxChangePercent) >= 50,
    cutoffChangePercent: cutoffRow?.maxChangePercent ?? null,
    bestChangePercent: rankedRows[0]?.maxChangePercent ?? null,
    baseline: {
      sample: rows.length,
      features: buildFeatureProfile(rows),
    },
    elite: {
      sample: eliteRows.length,
      features: buildFeatureProfile(eliteRows),
    },
  };
}

/**
 * --------------------------------------------------
 * TIMEFRAME ANALYSIS
 * --------------------------------------------------
 */

function analyzeTimeframe(rows) {
  const successful20 = getSuccessfulRows(rows, 20);

  const successful50 = getSuccessfulRows(rows, 50);

  const successful100 = getSuccessfulRows(rows, 100);

  return {
    overall: calculateSuccessStats(rows),

    baseline: {
      sample: rows.length,

      features: buildFeatureProfile(rows),
    },

    win20: {
      sample: successful20.length,

      features: buildFeatureProfile(successful20),
    },

    win50: {
      sample: successful50.length,

      features: buildFeatureProfile(successful50),
    },

    twoX: {
      sample: successful100.length,

      features: buildFeatureProfile(successful100),
    },
  };
}

/**
 * --------------------------------------------------
 * CHAIN ANALYSIS
 * --------------------------------------------------
 */

function analyzeChains(rows) {
  const chains = {};

  for (const row of rows) {
    if (!chains[row.chainId]) {
      chains[row.chainId] = [];
    }

    chains[row.chainId].push(row);
  }

  const result = {};

  for (const [chain, chainRows] of Object.entries(chains)) {
    result[chain] = {
      ...calculateSuccessStats(chainRows),
    };
  }

  return result;
}

/**
 * --------------------------------------------------
 * BUILD HISTORICAL PROFILE
 * --------------------------------------------------
 */

async function buildHistoricalProfile() {
  const { outcomeRows, signalRows, totalSignals, excludedSignals } =
    await loadHistoricalData();

  const profile = {
    generatedAt: new Date().toISOString(),

    trainingCutoffAt: new Date(Date.now() - CALIBRATION_WINDOW_MS).toISOString(),

    totalRows: outcomeRows.length,

    totalSignals,

    excludedSignals,

    timeframes: {},

    chains: {},

    signalPerformance: buildMaxChangeProfile(signalRows),

    eliteSignalPerformance: buildEliteSignalProfile(signalRows),

    calibration: buildChainCalibration(signalRows),

    calibrationByChain: Object.fromEntries(
      Object.entries(
        signalRows.reduce((groups, row) => {
          if (!groups[row.chainId]) groups[row.chainId] = [];
          groups[row.chainId].push(row);
          return groups;
        }, {}),
      ).map(([chainId, rows]) => [chainId, buildChainCalibration(rows)]),
    ),
  };

  for (const timeframe of TIMEFRAMES) {
    const timeframeRows = outcomeRows.filter((row) => row.timeframe === timeframe);

    if (timeframeRows.length < MIN_SAMPLE) {
      profile.timeframes[timeframe] = {
        sample: timeframeRows.length,

        reliable: false,

        message: "Not enough historical data",
      };

      continue;
    }

    profile.timeframes[timeframe] = {
      sample: timeframeRows.length,

      reliable: true,

      ...analyzeTimeframe(timeframeRows),
    };
  }

  profile.chains = analyzeChains(outcomeRows);

  return profile;
}

/**
 * --------------------------------------------------
 * CONSOLE OUTPUT
 * --------------------------------------------------
 */

function printFeatureStats(name, stats) {
  if (!stats) {
    console.log(`${name}: No data`);

    return;
  }

  console.log(
    `${name}: ` +
      `Sample=${stats.sample} | ` +
      `P25=${stats.p25} | ` +
      `P50=${stats.p50} | ` +
      `P75=${stats.p75} | ` +
      `P90=${stats.p90}`,
  );
}

function printProfile(title, profile) {
  console.log(`\n${title} | Sample: ${profile.sample}`);

  printFeatureStats("Pair Age", profile.features.pairAge);

  printFeatureStats("Market Cap", profile.features.marketCap);

  printFeatureStats("Liquidity", profile.features.liquidity);

  printFeatureStats("Volume 5m", profile.features.volume5m);

  printFeatureStats("Volume 1h", profile.features.volume1h);
}

/**
 * --------------------------------------------------
 * ANALYZE HISTORY
 * --------------------------------------------------
 */

async function analyzeHistory() {
  console.log("\n=================================");

  console.log("WHIZPER HISTORICAL ANALYZER");

  console.log("=================================\n");

  const profile = await buildHistoricalProfile();

  console.log(`Total outcome rows: ${profile.totalRows}`);

  if (profile.excludedSignals > 0) {
    console.log(
      `⚪ ${profile.excludedSignals} signal eksik performans veya zamanlama verisi nedeniyle analiz dışında bırakıldı.`,
    );
  }

  for (const [timeframe, data] of Object.entries(profile.timeframes)) {
    console.log("\n=================================");

    console.log(`TIMEFRAME: ${timeframe}`);

    console.log("=================================");

    console.log(`Sample: ${data.sample}`);

    if (!data.reliable) {
      console.log("⚠️ Not enough data");

      continue;
    }

    console.log(`\n+20%: ${(data.overall.win20Rate * 100).toFixed(1)}%`);

    console.log(`+50%: ${(data.overall.win50Rate * 100).toFixed(1)}%`);

    console.log(`2X: ${(data.overall.twoXRate * 100).toFixed(1)}%`);

    printProfile("BASELINE - ALL TOKENS", data.baseline);

    printProfile("WIN20 - +20% TOKENS", data.win20);

    printProfile("WIN50 - +50% TOKENS", data.win50);

    printProfile("2X - +100% TOKENS", data.twoX);
  }

  console.log("\n=================================");

  console.log("--- CHAINS ---");

  console.log("=================================");

  for (const [chain, data] of Object.entries(profile.chains)) {
    console.log(
      `${chain} | ` +
        `sample=${data.sample} | ` +
        `+20%=${(data.win20Rate * 100).toFixed(1)}% | ` +
        `+50%=${(data.win50Rate * 100).toFixed(1)}% | ` +
        `2X=${(data.twoXRate * 100).toFixed(1)}%`,
    );
  }

  console.log("\n=================================\n");

  return profile;
}

module.exports = {
  buildHistoricalProfile,
  analyzeHistory,
};
