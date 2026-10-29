const FILTERS = {
  minMarketCap: 30_000,
  maxMarketCap: 180_000,

  minLiquidity: 20_000,

  // Liquidity / Market Cap maksimum oranı
  // Örn: 70K MC + 50K Liquidity = %71.4 -> FAIL
  maxLiquidityMarketCapRatio: 0.6,

  minVolume5m: 10_000,
  // minVolume1h: 75_000,
  maxVolume1h: 300_000,

  minBuys5m: 20,

  maxPairAgeMinutes: 65,

  minVolume15m: 20_000,
  // Pair oluşturulduktan kaç dakika sonra Paid Order gelmiş olmalı?
  minPairToPaidMinutes: 0,
  maxPairToPaidMinutes: 90,

  // Profile Payment -> Whizper detection maksimum süresi
  maxPaymentToDetectionMinutes: 8,

  // İstenmeyen token isim/semboller
  blockedKeywords: ["doge", "dog", "inu", "elon","cat","bonk","DOG","INU","DOGE","BONK"],
};

function containsBlockedKeyword(value) {
  if (!value) return false;

  const text = String(value).toLowerCase();

  return FILTERS.blockedKeywords.some((keyword) => text.includes(keyword));
}

function checkFilters(data) {
  const reasons = [];

  // ============================================
  // MARKET CAP
  // ============================================

  if (
    data.marketCap === null ||
    data.marketCap < FILTERS.minMarketCap ||
    data.marketCap > FILTERS.maxMarketCap
  ) {
    reasons.push("market_cap");
  }

  // ============================================
  // LIQUIDITY
  // ============================================

  if (data.liquidity === null || data.liquidity < FILTERS.minLiquidity) {
    reasons.push("liquidity");
  }

  // ============================================
  // LIQUIDITY / MARKET CAP ORANI
  // ============================================

  if (
    data.marketCap !== null &&
    data.liquidity !== null &&
    data.marketCap > 0
  ) {
    const liquidityMarketCapRatio = data.liquidity / data.marketCap;

    if (liquidityMarketCapRatio > FILTERS.maxLiquidityMarketCapRatio) {
      reasons.push("liquidity_too_close_to_market_cap");
    }
  }

  // ============================================
  // VOLUME 5M
  // ============================================

  if (data.volume5m === null || data.volume5m < FILTERS.minVolume5m) {
    reasons.push("volume_5m");
  }

  // ============================================
  // VOLUME 1H
  // ============================================

  // if (data.volume1h === null || data.volume1h < FILTERS.minVolume1h) {
  //   reasons.push("min_volume_1h");
  // }

  if (data.volume1h === null || data.volume1h > FILTERS.maxVolume1h) {
    reasons.push("max_volume_1h");
  }

  // ============================================
  // BUYS 5M
  // ============================================

  if (data.buys5m < FILTERS.minBuys5m) {
    reasons.push("buys_5m");
  }

  // ============================================
  // PAIR AGE
  // ============================================

  if (
    data.pairAgeMinutes === null ||
    data.pairAgeMinutes > FILTERS.maxPairAgeMinutes
  ) {
    reasons.push("pair_age");
  }

  // ============================================
  // PAIR -> PAID ORDER
  // ============================================

  if (
    data.pairToPaidMinutes !== null &&
    (data.pairToPaidMinutes < FILTERS.minPairToPaidMinutes ||
      data.pairToPaidMinutes > FILTERS.maxPairToPaidMinutes)
  ) {
    reasons.push("pair_to_paid");
  }

  // ============================================
  // PROFILE PAYMENT -> WHIZPER DETECTION
  // ============================================

  if (
    data.paymentToDetectionMinutes !== null &&
    (data.paymentToDetectionMinutes < 0 ||
      data.paymentToDetectionMinutes > FILTERS.maxPaymentToDetectionMinutes)
  ) {
    reasons.push("payment_to_detection");
  }

  // ============================================
  // VOLUME 15M
  // ============================================

  if (data.volume15m !== null && data.volume15m < FILTERS.minVolume15m) {
    reasons.push("volume_15m");
  }


  // ============================================
  // TOKEN NAME / SYMBOL BLOCK
  // ============================================

  const tokenName = data.tokenName || "";
  const tokenSymbol = data.tokenSymbol || "";

  if (
    containsBlockedKeyword(tokenName) ||
    containsBlockedKeyword(tokenSymbol)
  ) {
    reasons.push("blocked_token_name");
  }

  return {
    passed: reasons.length === 0,
    reasons,
  };
}

module.exports = {
  FILTERS,
  checkFilters,
};
