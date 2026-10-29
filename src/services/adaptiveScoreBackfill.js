const { supabase } = require("./supabase");
const { getAdaptiveModel } = require("./adaptiveModel");
const { calculateMultiTimeframeAdaptiveScore } = require("./adaptiveScorer");
const { isEligibleForPerformanceAnalysis } = require("./signalDataQuality");

const PAGE_SIZE = 1000;
const UPDATE_BATCH_SIZE = 20;
const BACKFILL_ENABLED =
  String(process.env.ADAPTIVE_SCORE_BACKFILL_ENABLED || "false").toLowerCase() === "true";

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function fetchSignalsWithoutAdaptiveScore() {
  const signals = [];
  let from = 0;

  while (true) {
    const { data, error } = await supabase
      .from("signals")
      .select(
        "id, chain_id, token_address, detected_at, market_cap, liquidity_usd, volume_5m, volume_1h, buys_5m, sells_5m, pair_age_at_payment_minutes, payment_to_detection_minutes, max_change_percent, adaptive_score"
      )
      .is("adaptive_score", null)
      .order("detected_at", { ascending: true })
      .range(from, from + PAGE_SIZE - 1);

    if (error) {
      throw new Error(`Adaptive score backfill query error: ${error.message}`);
    }

    const page = data || [];
    signals.push(...page);
    if (page.length < PAGE_SIZE) return signals;
    from += PAGE_SIZE;
  }
}

async function backfillAdaptiveScores() {
  // Geçmiş skoru bugünkü modelle yazmak, gerçek zamanlı kalibrasyon raporunu
  // bozar. Yalnızca açıkça etkinleştirildiğinde araştırma amaçlı çalışır.
  if (!BACKFILL_ENABLED) {
    return { total: 0, saved: 0, skipped: 0, disabled: true };
  }

  let historicalProfile = null;

  // Bot açılışında Adaptive Analyzer kartı modeli yeniliyor olabilir.
  // Backfill, hazır model gelmeden geçmiş skoru hesaplamaz.
  for (let attempt = 0; attempt < 12; attempt++) {
    const result = await getAdaptiveModel();
    historicalProfile = result.historicalProfile;
    if (historicalProfile) break;
    await sleep(5000);
  }

  if (!historicalProfile) {
    throw new Error("Adaptive model hazır değil.");
  }

  const signals = await fetchSignalsWithoutAdaptiveScore();
  let saved = 0;
  let skipped = 0;

  for (let start = 0; start < signals.length; start += UPDATE_BATCH_SIZE) {
    const batch = signals.slice(start, start + UPDATE_BATCH_SIZE);

    const results = await Promise.all(
      batch.map(async (signal) => {
        if (!isEligibleForPerformanceAnalysis(signal)) {
          return { saved: false };
        }

        const adaptiveScore = calculateMultiTimeframeAdaptiveScore(
          signal,
          historicalProfile,
        );

        if (!adaptiveScore.reliable || !Number.isFinite(adaptiveScore.score)) {
          return { saved: false };
        }

        const { error } = await supabase
          .from("signals")
          .update({
            adaptive_score: adaptiveScore.score,
            adaptive_score_calculated_at: new Date().toISOString(),
            adaptive_score_backfilled: true,
          })
          .eq("id", signal.id);

        if (error) {
          throw new Error(
            `Adaptive score backfill update error (${signal.id}): ${error.message}`,
          );
        }

        return { saved: true };
      }),
    );

    for (const result of results) {
      if (result.saved) saved++;
      else skipped++;
    }
  }

  return { total: signals.length, saved, skipped };
}

module.exports = { backfillAdaptiveScores };
