require("dotenv").config();

const {
  analyzeHistory,
} = require("./services/historicalAnalyzer");

const {
  calculateAdaptiveScore,
} = require("./services/adaptiveScorer");

async function main() {
  console.log("\n=================================");
  console.log("WHIZPER ADAPTIVE SCORER TEST");
  console.log("=================================\n");

  // 1. Historical profili oluştur
  const profile = await analyzeHistory();

  if (!profile) {
    console.log("❌ Historical profile oluşturulamadı.");
    return;
  }

  // 2. Test amaçlı örnek signal
  const testSignal = {
    pair_age_at_payment_minutes: 8,
    market_cap: 75000,
    liquidity_usd: 30000,
    volume_5m: 25000,
    volume_1h: 120000,
  };

  // 3. Adaptive score hesapla
  const result = calculateAdaptiveScore(
    testSignal,
    profile,
    "1h"
  );

  console.log("\n========== TEST SIGNAL ==========");
  console.log(testSignal);

  console.log("\n========== ADAPTIVE RESULT ==========");
  console.log(JSON.stringify(result, null, 2));

  console.log("\n=================================\n");
}

main().catch((error) => {
  console.error("❌ Test hatası:", error);
});