function isFiniteNumber(value, { minimum = -Infinity, strictlyPositive = false } = {}) {
  if (value === null || value === undefined || value === "") {
    return false;
  }

  const number = Number(value);
  return Number.isFinite(number) && (strictlyPositive ? number > 0 : number >= minimum);
}

// Adaptive analiz ve performans istatistikleri yalnızca sinyal anındaki
// temel profil + zamanlama + ilk-24s peak sonucu eksiksiz olan kayıtları kullanır.
function isEligibleForPerformanceAnalysis(signal) {
  const detectedAt = signal.detected_at
    ? new Date(signal.detected_at).getTime()
    : NaN;

  return (
    Number.isFinite(detectedAt) &&
    isFiniteNumber(signal.market_cap, { strictlyPositive: true }) &&
    isFiniteNumber(signal.liquidity_usd, { strictlyPositive: true }) &&
    isFiniteNumber(signal.volume_5m, { minimum: 0 }) &&
    isFiniteNumber(signal.volume_1h, { minimum: 0 }) &&
    isFiniteNumber(signal.buys_5m, { minimum: 0 }) &&
    isFiniteNumber(signal.sells_5m, { minimum: 0 }) &&
    isFiniteNumber(signal.pair_age_at_payment_minutes, { minimum: 0 }) &&
    isFiniteNumber(signal.payment_to_detection_minutes, { minimum: 0 }) &&
    isFiniteNumber(signal.max_change_percent)
  );
}

module.exports = { isEligibleForPerformanceAnalysis };
