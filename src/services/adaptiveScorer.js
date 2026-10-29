/**
 * WHIZPER ADAPTIVE SCORER
 *
 * Historical BASELINE + WIN20 profillerini kullanarak
 * yeni tokenların adaptive score'unu hesaplar.
 *
 * Aşama 3:
 * - Feature confidence
 * - Baseline / WIN20 separation
 * - Adaptive weights
 * - Otomatik ağırlık güncelleme
 *
 * Elle sabit feature ağırlığı belirlenmez.
 */

const FEATURE_CONFIG = {
  pairAge: {
    direction: "lower",
    baseWeight: 1,
  },

  marketCap: {
    direction: "optimal",
    baseWeight: 1,
  },

  liquidity: {
    direction: "optimal",
    baseWeight: 1,
  },

  volume5m: {
    direction: "optimal",
    baseWeight: 1,
  },

  volume1h: {
    direction: "optimal",
    baseWeight: 1,
  },

  buys5m: {
    direction: "optimal",
    baseWeight: 1,
  },

  sells5m: {
    direction: "optimal",
    baseWeight: 1,
  },
};

const MIN_TIMEFRAME_SAMPLE = 20;
const MIN_FEATURE_SAMPLE = 10;
const FULL_CONFIDENCE_SAMPLE = 30;
const ADAPTIVE_TIMEFRAMES = [
  "5m",
  "15m",
  "30m",
  "1h",
  "3h",
  "6h",
  "12h",
  "24h",
];

// Geçmişte maksimum +50% yükselen profillerin etkisi. Zaman bazlı outcome
// verisi ana bileşen olarak kalır; max-change profili onu tamamlar.
const TIMEFRAME_OUTCOME_WEIGHT = 0.65;
const MAX_CHANGE_PROFILE_WEIGHT = 0.25;
const ELITE_SIGNAL_PROFILE_WEIGHT = 0.1;

/* =========================================================
   HELPERS
========================================================= */

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

function safeNumber(value) {
  if (value === null || value === undefined || value === "") {
    return null;
  }

  const number = Number(value);

  return Number.isFinite(number) ? number : null;
}

/* =========================================================
   PERCENTILE SCORE
========================================================= */

function scoreOptimal(value, stats) {
  if (!Number.isFinite(value) || !stats) {
    return null;
  }

  const p25 = safeNumber(stats.p25);
  const p50 = safeNumber(stats.p50);
  const p75 = safeNumber(stats.p75);
  const p90 = safeNumber(stats.p90);

  if (p25 === null || p50 === null || p75 === null || p90 === null) {
    return null;
  }

  if (value <= p25) {
    return 40;
  }

  if (value <= p50) {
    const ratio = (value - p25) / (p50 - p25 || 1);

    return 40 + ratio * 30;
  }

  if (value <= p75) {
    const ratio = (value - p50) / (p75 - p50 || 1);

    return 70 + ratio * 30;
  }

  if (value <= p90) {
    const ratio = (value - p75) / (p90 - p75 || 1);

    return 100 - ratio * 15;
  }

  return 85;
}

function scoreLowerIsBetter(value, stats) {
  if (!Number.isFinite(value) || !stats) {
    return null;
  }

  const p25 = safeNumber(stats.p25);
  const p50 = safeNumber(stats.p50);
  const p75 = safeNumber(stats.p75);
  const p90 = safeNumber(stats.p90);

  if (p25 === null || p50 === null || p75 === null || p90 === null) {
    return null;
  }

  if (value <= p25) {
    return 100;
  }

  if (value <= p50) {
    const ratio = (value - p25) / (p50 - p25 || 1);

    return 100 - ratio * 15;
  }

  if (value <= p75) {
    const ratio = (value - p50) / (p75 - p50 || 1);

    return 85 - ratio * 25;
  }

  if (value <= p90) {
    const ratio = (value - p75) / (p90 - p75 || 1);

    return 60 - ratio * 30;
  }

  return 20;
}

function scoreFeature(value, stats, direction) {
  if (direction === "lower") {
    return scoreLowerIsBetter(value, stats);
  }

  return scoreOptimal(value, stats);
}

/* =========================================================
   FEATURE EXTRACTION
========================================================= */

function extractSignalFeatures(signal) {
  return {
    pairAge: safeNumber(signal.pair_age_at_payment_minutes ?? signal.pairAge),

    marketCap: safeNumber(signal.market_cap ?? signal.marketCap),

    liquidity: safeNumber(signal.liquidity_usd ?? signal.liquidity),

    volume5m: safeNumber(signal.volume_5m ?? signal.volume5m),

    volume1h: safeNumber(signal.volume_1h ?? signal.volume1h),

    buys5m: safeNumber(signal.buys_5m ?? signal.buys5m),

    sells5m: safeNumber(signal.sells_5m ?? signal.sells5m),
  };
}

/* =========================================================
   FEATURE CONFIDENCE
========================================================= */

function calculateFeatureConfidence(baselineSample, win20Sample) {
  const baseline = Number(baselineSample);

  const win20 = Number(win20Sample);

  if (!Number.isFinite(baseline) || !Number.isFinite(win20)) {
    return 0;
  }

  const effectiveSample = Math.min(baseline, win20);

  /*
   * WIN20 sample küçükse feature'a
   * fazla güvenmiyoruz.
   */

  if (effectiveSample < MIN_FEATURE_SAMPLE) {
    return 0.25;
  }

  return clamp(effectiveSample / FULL_CONFIDENCE_SAMPLE, 0.25, 1);
}

/* =========================================================
   FEATURE SEPARATION
========================================================= */

function calculateFeatureSeparation(baselineStats, win20Stats) {
  if (!baselineStats || !win20Stats) {
    return 0;
  }

  const baselineMedian = safeNumber(baselineStats.p50);

  const winMedian = safeNumber(win20Stats.p50);

  if (baselineMedian === null || winMedian === null) {
    return 0;
  }

  const denominator = Math.max(
    Math.abs(baselineMedian),
    Math.abs(winMedian),
    1,
  );

  const difference = Math.abs(winMedian - baselineMedian);

  return clamp(difference / denominator, 0, 1);
}

/* =========================================================
   FEATURE IMPORTANCE
========================================================= */

/**
 * Feature importance artık:
 *
 * sample confidence
 * +
 * baseline/WIN20 separation
 *
 * üzerinden otomatik oluşuyor.
 */

function calculateFeatureImportance(baselineStats, win20Stats) {
  const baselineSample = Number(baselineStats?.sample);

  const win20Sample = Number(win20Stats?.sample);

  const confidence = calculateFeatureConfidence(baselineSample, win20Sample);

  const separation = calculateFeatureSeparation(baselineStats, win20Stats);

  /*
   * Separation tamamen 0 olsa bile
   * feature tamamen kapanmasın.
   */

  const separationFactor = 0.5 + separation * 0.5;

  const importance = confidence * separationFactor;

  return {
    baselineSample: Number.isFinite(baselineSample) ? baselineSample : 0,

    win20Sample: Number.isFinite(win20Sample) ? win20Sample : 0,

    confidence,

    separation,

    importance,
  };
}

/* =========================================================
   ADAPTIVE FEATURE SCORE
========================================================= */

function calculateFeatureAdaptiveScore({
  value,
  baselineStats,
  win20Stats,
  direction,
}) {
  if (!Number.isFinite(value)) {
    return null;
  }

  const baselineScore = scoreFeature(value, baselineStats, direction);

  const win20Score = scoreFeature(value, win20Stats, direction);

  /*
   * İki profil de varsa:
   *
   * WIN20 = ana referans
   * BASELINE = karşılaştırma
   */

  if (Number.isFinite(baselineScore) && Number.isFinite(win20Score)) {
    const advantage = win20Score - baselineScore;

    let score = win20Score * 0.7 + baselineScore * 0.3;

    /*
     * Başarılı profile belirgin şekilde
     * daha yakınsa küçük bonus.
     */

    if (advantage > 15) {
      score += 5;
    }

    /*
     * Genel profile göre belirgin şekilde
     * daha kötü ise küçük ceza.
     */

    if (advantage < -15) {
      score -= 5;
    }

    return clamp(score, 0, 100);
  }

  /*
   * Sadece WIN20 varsa
   */

  if (Number.isFinite(win20Score)) {
    return clamp(win20Score, 0, 100);
  }

  /*
   * Sadece baseline varsa
   */

  if (Number.isFinite(baselineScore)) {
    return clamp(baselineScore, 0, 100);
  }

  return null;
}

/* =========================================================
   ADAPTIVE MODEL BUILDER
========================================================= */

/**
 * Historical profile'dan otomatik model çıkarır.
 *
 * Bu fonksiyon Aşama 3'ün temelidir.
 *
 * Yeni outcome verileri geldikçe tekrar çağrıldığında
 * yeni ağırlıkları üretir.
 */

function buildAdaptiveModel(historicalProfile, timeframe = "1h") {
  const timeframeProfile = historicalProfile?.timeframes?.[timeframe];

  if (!timeframeProfile) {
    return null;
  }

  const sample = Number(timeframeProfile.sample);

  if (!Number.isFinite(sample) || sample < MIN_TIMEFRAME_SAMPLE) {
    return {
      reliable: false,
      reason: "Yetersiz timeframe sample.",
      timeframe,
      sample,
    };
  }

  const baseline = timeframeProfile.baseline;

  const win20 = timeframeProfile.win20;

  if (!baseline || !win20) {
    return {
      reliable: false,
      reason: "Baseline veya WIN20 bulunamadı.",
      timeframe,
      sample,
    };
  }

  const modelFeatures = {};
  const rawWeights = {};

  for (const [featureName, config] of Object.entries(FEATURE_CONFIG)) {
    const baselineStats = baseline.features?.[featureName];

    const win20Stats = win20.features?.[featureName];

    const importance = calculateFeatureImportance(baselineStats, win20Stats);

    modelFeatures[featureName] = {
      ...importance,
      direction: config.direction,
    };

    rawWeights[featureName] = config.baseWeight * importance.importance;
  }

  /*
   * Normalize
   */

  const totalRawWeight = Object.values(rawWeights).reduce(
    (sum, value) => sum + value,
    0,
  );

  if (totalRawWeight <= 0) {
    return {
      reliable: false,
      reason: "Adaptive weight üretilemedi.",
      timeframe,
      sample,
    };
  }

  const weights = {};

  for (const featureName of Object.keys(rawWeights)) {
    weights[featureName] = rawWeights[featureName] / totalRawWeight;
  }

  /*
   * Ortalama confidence
   */

  const confidenceValues = Object.values(modelFeatures)
    .map((feature) => feature.confidence)
    .filter(Number.isFinite);

  const averageConfidence = confidenceValues.length
    ? confidenceValues.reduce((sum, value) => sum + value, 0) /
      confidenceValues.length
    : 0;

  return {
    reliable: sample >= MIN_TIMEFRAME_SAMPLE && averageConfidence >= 0.5,

    timeframe,

    sample,

    averageConfidence,

    weights,

    features: modelFeatures,
  };
}

/* =========================================================
   MAIN SCORE FUNCTION
========================================================= */

function calculateAdaptiveScore(signal, historicalProfile, timeframe = "1h") {
  const model = buildAdaptiveModel(historicalProfile, timeframe);

  if (!model || !model.reliable) {
    return {
      score: null,
      reliable: false,
      reason: model?.reason || "Adaptive model güvenilir değil.",
    };
  }

  const timeframeProfile = historicalProfile.timeframes[timeframe];

  const baseline = timeframeProfile.baseline;

  const win20 = timeframeProfile.win20;

  const features = extractSignalFeatures(signal);

  const featureResults = {};

  let weightedScore = 0;
  let totalWeight = 0;

  for (const [featureName, config] of Object.entries(FEATURE_CONFIG)) {
    const value = features[featureName];

    const baselineStats = baseline.features?.[featureName];

    const win20Stats = win20.features?.[featureName];

    const adaptiveScore = calculateFeatureAdaptiveScore({
      value,
      baselineStats,
      win20Stats,
      direction: config.direction,
    });

    const weight = model.weights[featureName] || 0;

    const modelFeature = model.features[featureName];

    const baselineScore = scoreFeature(value, baselineStats, config.direction);

    const win20Score = scoreFeature(value, win20Stats, config.direction);

    featureResults[featureName] = {
      value,

      baselineScore: Number.isFinite(baselineScore)
        ? Number(baselineScore.toFixed(2))
        : null,

      win20Score: Number.isFinite(win20Score)
        ? Number(win20Score.toFixed(2))
        : null,

      adaptiveScore: Number.isFinite(adaptiveScore)
        ? Number(adaptiveScore.toFixed(2))
        : null,

      weight: Number(weight.toFixed(4)),

      confidence: modelFeature?.confidence ?? 0,

      separation: modelFeature?.separation ?? 0,

      baselineSample: modelFeature?.baselineSample ?? 0,

      win20Sample: modelFeature?.win20Sample ?? 0,
    };

    if (Number.isFinite(adaptiveScore) && weight > 0) {
      weightedScore += adaptiveScore * weight;

      totalWeight += weight;
    }
  }

  if (totalWeight <= 0) {
    return {
      score: null,
      reliable: false,
      reason: "Geçerli feature bulunamadı.",
    };
  }

  const finalScore = Math.round(weightedScore / totalWeight);

  return {
    score: clamp(finalScore, 0, 100),

    reliable: model.reliable,

    timeframe,

    sample: model.sample,

    averageFeatureConfidence: Number(model.averageConfidence.toFixed(3)),

    weights: model.weights,

    features: featureResults,

    values: features,
  };
}

function findCalibrationBin(feature, value) {
  if (!feature || !Number.isFinite(value)) return null;
  const boundaries = feature.boundaries || [];
  let index = boundaries.findIndex((boundary) => value <= boundary);
  if (index === -1) index = boundaries.length;
  return feature.bins?.[index] || null;
}

// Adaptive v2 doğrudan "bu feature aralığında +50% olma olasılığı"nı
// puanlar. Böylece 80 puan, percentile benzerliği değil yüksek tarihsel
// başarı olasılığı anlamına gelir.
function calculateCalibratedAdaptiveScore(signal, historicalProfile) {
  const chainId = signal.chain_id ?? signal.chainId;
  const calibration = historicalProfile?.calibrationByChain?.[chainId];

  if (!calibration?.reliable) {
    return {
      score: null,
      reliable: false,
      reason: `${chainId || "Unknown"} chain için yeterli 24h +50% eğitim verisi yok.`,
      modelVersion: "adaptive-v2-chain-win50",
      target: "max_change_50_first_24h",
    };
  }

  const values = extractSignalFeatures(signal);
  const contributions = [];

  for (const [featureName, value] of Object.entries(values)) {
    const feature = calibration.features?.[featureName];
    const bin = findCalibrationBin(feature, value);
    if (!bin || !Number.isFinite(feature?.importance)) continue;

    // Küçük binlerde global chain başarısına yaklaşarak aşırı öğrenmeyi önler.
    const confidence = clamp(bin.sample / 20, 0, 1);
    const calibratedRate =
      bin.winRate * confidence + calibration.baseWinRate * (1 - confidence);

    contributions.push({
      feature: featureName,
      value,
      binSample: bin.sample,
      binWinRate: bin.winRate,
      calibratedRate,
      weight: feature.importance,
    });
  }

  const totalWeight = contributions.reduce((sum, item) => sum + item.weight, 0);
  if (totalWeight <= 0) {
    return {
      score: null,
      reliable: false,
      reason: "Kalibrasyon için geçerli feature bulunamadı.",
      modelVersion: "adaptive-v2-chain-win50",
      target: calibration.target,
    };
  }

  const probability = contributions.reduce(
    (sum, item) => sum + item.calibratedRate * item.weight,
    0,
  ) / totalWeight;

  return {
    score: Math.round(clamp(probability * 100, 0, 100)),
    reliable: true,
    target: calibration.target,
    modelVersion: "adaptive-v2-chain-win50",
    trainedThroughAt: historicalProfile.trainingCutoffAt || historicalProfile.generatedAt,
    chainId,
    sample: calibration.sample,
    baseWinRate: Number((calibration.baseWinRate * 100).toFixed(2)),
    contributions: contributions.map((item) => ({
      ...item,
      binWinRate: Number((item.binWinRate * 100).toFixed(2)),
      calibratedRate: Number((item.calibratedRate * 100).toFixed(2)),
      weight: Number((item.weight / totalWeight).toFixed(4)),
    })),
  };
}

function calculateMultiTimeframeAdaptiveScore(signal, historicalProfile) {
  return calculateCalibratedAdaptiveScore(signal, historicalProfile);
}

function calculateSignalPerformanceScore(signal, historicalProfile) {
  const performanceProfile = historicalProfile?.signalPerformance;

  if (!performanceProfile?.reliable) {
    return {
      score: null,
      reliable: false,
      reason: "Yeterli +50% signal performans verisi yok.",
    };
  }

  const baseline = performanceProfile.baseline;
  const win50 = performanceProfile.win50;
  const features = extractSignalFeatures(signal);
  const weights = {};
  const featureResults = {};

  for (const [featureName, config] of Object.entries(FEATURE_CONFIG)) {
    const importance = calculateFeatureImportance(
      baseline.features?.[featureName],
      win50.features?.[featureName],
    );

    weights[featureName] = config.baseWeight * importance.importance;
  }

  const totalRawWeight = Object.values(weights).reduce(
    (sum, weight) => sum + weight,
    0,
  );

  if (totalRawWeight <= 0) {
    return {
      score: null,
      reliable: false,
      reason: "Signal performans ağırlıkları üretilemedi.",
    };
  }

  let weightedScore = 0;
  let totalWeight = 0;

  for (const [featureName, config] of Object.entries(FEATURE_CONFIG)) {
    const value = features[featureName];
    const weight = weights[featureName] / totalRawWeight;
    const featureScore = calculateFeatureAdaptiveScore({
      value,
      baselineStats: baseline.features?.[featureName],
      win20Stats: win50.features?.[featureName],
      direction: config.direction,
    });

    featureResults[featureName] = {
      value,
      score: Number.isFinite(featureScore)
        ? Number(featureScore.toFixed(2))
        : null,
      weight: Number(weight.toFixed(4)),
    };

    if (Number.isFinite(featureScore) && weight > 0) {
      weightedScore += featureScore * weight;
      totalWeight += weight;
    }
  }

  if (totalWeight <= 0) {
    return {
      score: null,
      reliable: false,
      reason: "Geçerli signal performans özelliği bulunamadı.",
    };
  }

  return {
    score: Math.round(weightedScore / totalWeight),
    reliable: true,
    sample: performanceProfile.sample,
    successfulSample: performanceProfile.successfulSample,
    weights,
    features: featureResults,
  };
}

function calculateEliteSignalScore(signal, historicalProfile) {
  const profile = historicalProfile?.eliteSignalPerformance;

  if (!profile?.reliable) {
    return {
      score: null,
      reliable: false,
      reason: "Yeterli elite signal performans verisi yok.",
    };
  }

  const baseline = profile.baseline;
  const elite = profile.elite;
  const features = extractSignalFeatures(signal);
  const rawWeights = {};

  for (const [featureName, config] of Object.entries(FEATURE_CONFIG)) {
    const importance = calculateFeatureImportance(
      baseline.features?.[featureName],
      elite.features?.[featureName],
    );
    rawWeights[featureName] = config.baseWeight * importance.importance;
  }

  const totalRawWeight = Object.values(rawWeights).reduce(
    (sum, weight) => sum + weight,
    0,
  );
  if (totalRawWeight <= 0) {
    return { score: null, reliable: false, reason: "Elite profil ağırlıkları üretilemedi." };
  }

  let weightedScore = 0;
  let totalWeight = 0;
  for (const [featureName, config] of Object.entries(FEATURE_CONFIG)) {
    const weight = rawWeights[featureName] / totalRawWeight;
    const score = calculateFeatureAdaptiveScore({
      value: features[featureName],
      baselineStats: baseline.features?.[featureName],
      win20Stats: elite.features?.[featureName],
      direction: config.direction,
    });
    if (Number.isFinite(score) && weight > 0) {
      weightedScore += score * weight;
      totalWeight += weight;
    }
  }

  if (totalWeight <= 0) {
    return { score: null, reliable: false, reason: "Elite profile için geçerli feature yok." };
  }

  return {
    score: Math.round(weightedScore / totalWeight),
    reliable: true,
    sample: profile.sample,
    eliteSample: profile.eliteSample,
    cutoffChangePercent: profile.cutoffChangePercent,
  };
}

module.exports = {
  ADAPTIVE_TIMEFRAMES,
  calculateAdaptiveScore,
  calculateMultiTimeframeAdaptiveScore,
  buildAdaptiveModel,
  extractSignalFeatures,
};
