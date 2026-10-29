const FILTERS = {
  minMarketCap: 40_000,
  maxMarketCap: 280_000,

  minLiquidity: 20_000,

  minVolume5m: 20_000,
  minVolume1h: 50_000,
  maxVolume1h: 300_000,

  maxPairAgeMinutes: 65,

  minVolume15m: 20_000,

  // Pair oluşturulduktan kaç dakika sonra Paid Order gelmiş olmalı?
  minPairToPaidMinutes: 0,
  maxPairToPaidMinutes: 90,
};

function checkFilters(data) {
  const reasons = [];

  if (
    data.marketCap === null ||
    data.marketCap < FILTERS.minMarketCap ||
    data.marketCap > FILTERS.maxMarketCap
  ) {
    reasons.push("market_cap");
  }

  if (data.liquidity === null || data.liquidity < FILTERS.minLiquidity) {
    reasons.push("liquidity");
  }

  if (data.volume5m === null || data.volume5m < FILTERS.minVolume5m) {
    reasons.push("volume_5m");
  }

  if (data.volume1h === null || data.volume1h < FILTERS.minVolume1h) {
    reasons.push("volume_1h");
  }

  if (
    data.volume1h !== null &&
    data.volume1h !== undefined &&
    data.volume1h > FILTERS.maxVolume1h
  ) {
    reasons.push("volume_1h_too_high");
  }

  if (
    data.pairAgeMinutes === null ||
    data.pairAgeMinutes > FILTERS.maxPairAgeMinutes
  ) {
    reasons.push("pair_age");
  }

  if (
    data.pairToPaidMinutes !== null &&
    data.pairToPaidMinutes > FILTERS.maxPairToPaidMinutes
  ) {
    reasons.push("pair_to_paid");
  }

  if (data.volume15m !== null && data.volume15m < FILTERS.minVolume15m) {
    reasons.push("volume_15m");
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
