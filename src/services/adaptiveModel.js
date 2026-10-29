/**
 * WHIZPER SELF-ADJUSTING ADAPTIVE MODEL
 *
 * Historical profile'i belirli aralıklarla yeniler.
 *
 * Amaç:
 *
 * Yeni outcome'lar
 *      ↓
 * Historical Analyzer
 *      ↓
 * Yeni adaptive model
 *      ↓
 * Yeni feature weights
 *
 * Scanner her dakika çalışsa bile
 * historical analyzer her dakika çalışmaz.
 */

const { analyzeHistory } = require("./historicalAnalyzer");

const { ADAPTIVE_TIMEFRAMES, buildAdaptiveModel } = require("./adaptiveScorer");

/* =========================================================
   CONFIG
========================================================= */

/*
 * 1 saat.
 *
 * Tarihsel analiz ağır olduğu için saatlik yenileme yeterlidir.
 */

const MODEL_REFRESH_MS = 60 * 60 * 1000;

/* =========================================================
   CACHE
========================================================= */

let cachedHistoricalProfile = null;

let cachedModels = {};

let lastRefreshAt = 0;

let refreshInProgress = false;

/* =========================================================
   REFRESH MODEL
========================================================= */

async function refreshAdaptiveModel(force = false) {
  const now = Date.now();

  const modelStillFresh =
    cachedHistoricalProfile && now - lastRefreshAt < MODEL_REFRESH_MS;

  if (!force && modelStillFresh) {
    return {
      historicalProfile: cachedHistoricalProfile,

      models: cachedModels,

      refreshed: false,

      lastRefreshAt,
    };
  }

  /*
   * Aynı anda iki refresh çalışmasını engelle.
   */

  if (refreshInProgress) {
    return {
      historicalProfile: cachedHistoricalProfile,

      models: cachedModels,

      refreshed: false,

      refreshing: true,

      lastRefreshAt,
    };
  }

  refreshInProgress = true;

  try {
    console.log("\n🧠 WHIZPER ADAPTIVE MODEL REFRESH");

    console.log("Historical data yeniden analiz ediliyor...");

    const profile = await analyzeHistory();

    if (!profile) {
      throw new Error("Historical profile oluşturulamadı.");
    }

    /*
     * Şimdilik kullandığımız
     * ana timeframe'ler.
     */

    const models = {};

    for (const timeframe of ADAPTIVE_TIMEFRAMES) {
      const model = buildAdaptiveModel(profile, timeframe);

      if (model && model.reliable) {
        models[timeframe] = model;
      }
    }

    /*
     * Cache güncelle
     */

    cachedHistoricalProfile = profile;

    cachedModels = models;

    lastRefreshAt = Date.now();

    console.log("✅ Adaptive model güncellendi.");

    console.log(`🕒 Refresh: ${new Date(lastRefreshAt).toLocaleTimeString()}`);

    console.log("📊 Aktif modeller:", Object.keys(models).join(", "));

    return {
      historicalProfile: cachedHistoricalProfile,

      models: cachedModels,

      refreshed: true,

      lastRefreshAt,
    };
  } catch (error) {
    console.error("❌ Adaptive model refresh hatası:", error.message);

    /*
     * Eski model varsa onu kullanmaya devam et.
     */

    return {
      historicalProfile: cachedHistoricalProfile,

      models: cachedModels,

      refreshed: false,

      error: error.message,

      lastRefreshAt,
    };
  } finally {
    refreshInProgress = false;
  }
}

/* =========================================================
   GET MODEL
========================================================= */

async function getAdaptiveModel(timeframe = "1h") {
  const result = await refreshAdaptiveModel(false);

  return {
    model: result.models?.[timeframe] || null,

    historicalProfile: result.historicalProfile,

    refreshed: result.refreshed,

    lastRefreshAt: result.lastRefreshAt,
  };
}

/* =========================================================
   FORCE REFRESH
========================================================= */

async function forceRefreshAdaptiveModel() {
  return refreshAdaptiveModel(true);
}

/* =========================================================
   STATUS
========================================================= */

function getAdaptiveModelStatus() {
  return {
    initialized: Boolean(cachedHistoricalProfile),

    lastRefreshAt,

    lastRefresh: lastRefreshAt ? new Date(lastRefreshAt).toISOString() : null,

    ageMs: lastRefreshAt ? Date.now() - lastRefreshAt : null,

    activeTimeframes: Object.keys(cachedModels),
  };
}

module.exports = {
  refreshAdaptiveModel,
  getAdaptiveModel,
  forceRefreshAdaptiveModel,
  getAdaptiveModelStatus,
};
