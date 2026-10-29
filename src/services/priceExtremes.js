// Giriş market cap'ine göre zirve, dip ve "zirveden önceki en derin düşüş"
// takibi. Sinyaller ve kontrol grubu adayları aynı hesabı kullanır.
//
// state alanları DB kolonlarıyla aynıdır:
//   max_market_cap, max_change_percent, min_market_cap, min_change_percent,
//   max_drawdown_before_peak_percent
//
// Değişiklik yoksa null döner; varsa yalnızca yazılması gereken kolonları döner.
function computeExtremesUpdate({ entryMarketCap, currentMarketCap, state, now = new Date() }) {
  const entry = Number(entryMarketCap);
  const current = Number(currentMarketCap);

  if (!Number.isFinite(entry) || entry <= 0 || !Number.isFinite(current) || current <= 0) {
    return null;
  }

  const toChange = (marketCap) => ((marketCap - entry) / entry) * 100;
  const changePercent = toChange(current);

  const storedMax = Number(state.max_market_cap);
  const oldMax = Number.isFinite(storedMax) && storedMax > 0 ? storedMax : entry;
  const oldMaxChange = Number(state.max_change_percent);

  const storedMin = Number(state.min_market_cap);
  const oldMin = Number.isFinite(storedMin) && storedMin > 0 ? storedMin : entry;
  const minIsUnset = !(Number.isFinite(storedMin) && storedMin > 0);

  const update = {};
  const nowIso = now.toISOString();

  // Dip önce güncellenir: aynı ölçümde hem dip hem zirve olamaz, ama zirveden
  // önceki drawdown o ana kadarki dibi içermelidir.
  const nextMin = Math.min(oldMin, current);
  if (current < oldMin || minIsUnset) {
    update.min_market_cap = nextMin;
    update.min_change_percent = toChange(nextMin);
    if (current < oldMin) update.min_reached_at = nowIso;
  }

  if (
    current > oldMax ||
    !Number.isFinite(oldMaxChange) ||
    changePercent > oldMaxChange
  ) {
    const nextMax = Math.max(current, oldMax);
    update.max_market_cap = nextMax;
    update.max_change_percent = Math.max(
      changePercent,
      Number.isFinite(oldMaxChange) ? oldMaxChange : changePercent,
    );

    if (current > oldMax) {
      update.max_reached_at = nowIso;
      update.max_drawdown_before_peak_percent = toChange(nextMin);
    }
  }

  return Object.keys(update).length > 0 ? update : null;
}

module.exports = { computeExtremesUpdate };
