// Outcome ölçümlerinde "veri yok" ile "token öldü" ayrımı.
//
// ok                → normal ölçüm
// liquidity_removed → pair duruyor ama likidite çekilmiş (rug); analizde -100%
// pair_missing      → bot çalışırken pair DexScreener'dan kaybolmuş; analizde -100%
// missed            → bot kapalıydı / API hatası; ölçüm bilinmiyor, analiz dışı
const OUTCOME_STATUS = {
  OK: "ok",
  LIQUIDITY_REMOVED: "liquidity_removed",
  PAIR_MISSING: "pair_missing",
  MISSED: "missed",
};

const DEAD_OUTCOME_STATUSES = new Set([
  OUTCOME_STATUS.LIQUIDITY_REMOVED,
  OUTCOME_STATUS.PAIR_MISSING,
]);

const DEAD_LIQUIDITY_USD = 1_000;
// Giriş anında bundan az likiditesi olan (ör. bonding curve) tokenlarda düşük
// likidite "çekildi" anlamına gelmez.
const MIN_ENTRY_LIQUIDITY_FOR_RUG_USD = 5_000;
// Grace penceresinde pair en az bu kadar kez bulunamadıysa pair_missing sayılır.
const MIN_MISSING_ATTEMPTS = 2;

function isLiquidityRemoved(currentLiquidity, entryLiquidity = null) {
  const current = Number(currentLiquidity);
  if (currentLiquidity === null || currentLiquidity === undefined) return false;
  if (!Number.isFinite(current) || current >= DEAD_LIQUIDITY_USD) return false;

  if (entryLiquidity === null || entryLiquidity === undefined) return true;
  return Number(entryLiquidity) >= MIN_ENTRY_LIQUIDITY_FOR_RUG_USD;
}

function tokenKey(chainId, tokenAddress) {
  if (!tokenAddress) return null;
  return chainId === "solana"
    ? `${chainId}:${tokenAddress}`
    : `${chainId}:${String(tokenAddress).toLowerCase()}`;
}

// Aynı token için en likit pair'i seçerek tokenKey → pair map'i üretir.
function buildPairMap(chainId, pairs) {
  const pairMap = new Map();

  for (const pair of pairs || []) {
    const key = tokenKey(chainId, pair.baseToken?.address);
    if (!key) continue;

    const existing = pairMap.get(key);
    const pairLiquidity = Number(pair.liquidity?.usd) || 0;
    const existingLiquidity = Number(existing?.liquidity?.usd) || 0;

    if (!existing || pairLiquidity > existingLiquidity) {
      pairMap.set(key, pair);
    }
  }

  return pairMap;
}

module.exports = {
  OUTCOME_STATUS,
  DEAD_OUTCOME_STATUSES,
  MIN_MISSING_ATTEMPTS,
  isLiquidityRemoved,
  tokenKey,
  buildPairMap,
};
