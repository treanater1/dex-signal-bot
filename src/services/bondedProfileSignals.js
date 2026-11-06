// BONDED SONRASI PROFİL SİNYALLERİ (yalnızca ölçüm, karar vermez)
//
// Profil ödemesi bonding curve aşamasında görülen Solana tokenlarında likit
// pair yoktur ve normal akışta "no_pair" olarak elenirler. Token sonradan
// bonded olursa (likit pair açılır) normal sinyal filtresi uygulanır; ancak
// ödeme bonded'dan önce olduğu için süre kuralları bonded anından sayılır:
//   pair_to_paid        → uygulanmaz
//   payment_to_detection → bonded → yakalama süresi (en fazla 8 dk)
//
// Sonuçlar bonded_profile_signals tablosuna yazılır. Telegram, paper trade ve
// signals tablosu etkilenmez.
const { getTokenPairsBatch, selectBestPair } = require("../api/dexscreener");
const { supabase } = require("./supabase");
const { checkFilters } = require("./filter");
const { calculateScore } = require("./scoring");
const { processProfileCandidates } = require("./profileCandidates");

const WATCH_WINDOW_MS = 24 * 60 * 60 * 1000;
// Filtrenin payment_to_detection sınırıyla aynı: bonded'dan sonra bu süre
// içinde geçemeyen token, son gözlemiyle "geçmedi" olarak kaydedilir.
const MAX_BOND_TO_DETECTION_MINUTES = 8;
const PAGE_SIZE = 1000;
// .in() filtresi URL'ye yazılır; uzun adres listeleri parçalanır.
const IN_FILTER_SIZE = 150;
const BATCH_SIZE = 30;
const BATCH_DELAY = 250;

const BONDED_SOURCE = {
  table: "bonded_profile_signals",
  outcomesTable: "bonded_profile_signal_outcomes",
  onlyPairFound: false,
};

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function numberOrNull(value) {
  if (value === null || value === undefined || value === "") return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

async function loadColumnValues(table, columns, applyFilter) {
  const rows = [];

  for (let from = 0; ; from += PAGE_SIZE) {
    const { data, error } = await applyFilter(supabase.from(table).select(columns))
      .order("id")
      .range(from, from + PAGE_SIZE - 1);

    if (error) throw new Error(`${table} query error: ${error.message}`);

    rows.push(...(data || []));
    if (!data || data.length < PAGE_SIZE) break;
  }

  return rows;
}

/**
 * Bonding curve'deyken ödemesi görülmüş, henüz sonuçlanmamış adaylar.
 * Aynı token için yalnızca en son ödeme izlenir.
 */
async function loadWatchlist(now) {
  const since = new Date(now - WATCH_WINDOW_MS).toISOString();

  const candidates = await loadColumnValues(
    "profile_candidates",
    "id, chain_id, token_address, payment_timestamp, detected_at",
    (query) =>
      query.eq("chain_id", "solana").eq("pair_found", false).gte("detected_at", since),
  );
  if (candidates.length === 0) return [];

  const addresses = [...new Set(candidates.map((candidate) => candidate.token_address))];
  const settled = new Set();

  // Zaten kaydedilmiş veya normal akışta sinyal olmuş tokenlar izlenmez.
  for (let i = 0; i < addresses.length; i += IN_FILTER_SIZE) {
    const batch = addresses.slice(i, i + IN_FILTER_SIZE);
    const [bonded, signals] = await Promise.all([
      supabase.from("bonded_profile_signals").select("token_address").in("token_address", batch),
      supabase.from("signals").select("token_address").in("token_address", batch),
    ]);

    if (bonded.error) throw new Error(`Bonded signals query error: ${bonded.error.message}`);
    if (signals.error) throw new Error(`Signals query error: ${signals.error.message}`);

    for (const row of [...(bonded.data || []), ...(signals.data || [])]) {
      settled.add(row.token_address);
    }
  }

  const latestByToken = new Map();
  for (const candidate of candidates) {
    if (settled.has(candidate.token_address)) continue;
    const current = latestByToken.get(candidate.token_address);
    if (!current || candidate.payment_timestamp > current.payment_timestamp) {
      latestByToken.set(candidate.token_address, candidate);
    }
  }

  return [...latestByToken.values()];
}

function evaluateBondedPair(candidate, pair, detectedAt) {
  const bondedAt = pair.pairCreatedAt ? new Date(pair.pairCreatedAt) : null;
  const paymentAt = new Date(candidate.payment_timestamp);
  const bondToDetectionMinutes = bondedAt
    ? (detectedAt.getTime() - bondedAt.getTime()) / 60000
    : null;

  const marketCap = numberOrNull(pair.marketCap);
  const liquidity = numberOrNull(pair.liquidity?.usd);
  const volume5m = numberOrNull(pair.volume?.m5);
  const volume1h = numberOrNull(pair.volume?.h1);
  const buys5m = Number(pair.txns?.m5?.buys) || 0;
  const sells5m = Number(pair.txns?.m5?.sells) || 0;

  const filterResult = checkFilters({
    marketCap,
    liquidity,
    volume5m,
    volume1h,
    buys5m,
    sells5m,
    pairAgeMinutes: bondToDetectionMinutes,
    pairToPaidMinutes: null,
    paymentToDetectionMinutes: bondToDetectionMinutes,
    tokenName: pair.baseToken?.name || null,
    tokenSymbol: pair.baseToken?.symbol || null,
  });

  const scoreData = calculateScore({
    chainId: candidate.chain_id,
    pairAgeMinutes: bondToDetectionMinutes,
    marketCap,
    liquidity,
    volume5m,
    volume1h,
  });

  return {
    passed: filterResult.passed,
    bondToDetectionMinutes,
    row: {
      chain_id: candidate.chain_id,
      token_address: candidate.token_address,
      payment_timestamp: candidate.payment_timestamp,
      candidate_id: candidate.id,
      bonded_at: bondedAt ? bondedAt.toISOString() : null,
      detected_at: detectedAt.toISOString(),
      payment_to_bond_minutes: bondedAt
        ? (bondedAt.getTime() - paymentAt.getTime()) / 60000
        : null,
      bond_to_detection_minutes: bondToDetectionMinutes,
      token_name: pair.baseToken?.name || null,
      token_symbol: pair.baseToken?.symbol || null,
      pair_address: pair.pairAddress || null,
      dex_id: pair.dexId || null,
      market_cap: marketCap,
      liquidity_usd: liquidity,
      volume_5m: volume5m,
      volume_1h: volume1h,
      buys_5m: buys5m,
      sells_5m: sells5m,
      score: scoreData.score,
      filter_passed: filterResult.passed,
      filter_reasons: filterResult.reasons,
      max_market_cap: marketCap,
      max_change_percent: marketCap ? 0 : null,
      min_market_cap: marketCap,
      min_change_percent: marketCap ? 0 : null,
    },
  };
}

/**
 * İzleme listesindeki tokenlardan bonded olanları değerlendirir.
 * Filtreyi geçen hemen kaydedilir; geçemeyen, bonded'dan sonraki 8 dakika
 * boyunca her turda yeniden denenir ve süre dolunca son haliyle kaydedilir.
 */
async function scanBondedProfiles({ dryRun = false } = {}) {
  const now = Date.now();
  const watchlist = await loadWatchlist(now);
  const result = { watched: watchlist.length, bonded: 0, passed: 0, failed: 0, rows: [] };
  if (watchlist.length === 0) return result;

  for (let i = 0; i < watchlist.length; i += BATCH_SIZE) {
    const batch = watchlist.slice(i, i + BATCH_SIZE);

    let pairs;
    try {
      pairs = await getTokenPairsBatch("solana", batch.map((c) => c.token_address));
    } catch (error) {
      console.log("⚠️ Bonded izleme batch alınamadı:", error.message);
      continue;
    }

    const detectedAt = new Date();

    for (const candidate of batch) {
      // Likiditesiz (hâlâ bonding curve'deki) pair seçilmez.
      const pair = selectBestPair(pairs, "solana", candidate.token_address);
      if (!pair) continue;

      result.bonded++;
      const evaluation = evaluateBondedPair(candidate, pair, detectedAt);

      if (
        !evaluation.passed &&
        evaluation.bondToDetectionMinutes !== null &&
        evaluation.bondToDetectionMinutes <= MAX_BOND_TO_DETECTION_MINUTES
      ) {
        continue;
      }

      result[evaluation.passed ? "passed" : "failed"]++;
      result.rows.push(evaluation.row);
    }

    if (i + BATCH_SIZE < watchlist.length) await wait(BATCH_DELAY);
  }

  if (!dryRun && result.rows.length > 0) {
    const { error } = await supabase
      .from("bonded_profile_signals")
      .upsert(result.rows, {
        onConflict: "chain_id,token_address,payment_timestamp",
        ignoreDuplicates: true,
      });

    if (error) throw new Error(`Bonded signal save error: ${error.message}`);

    for (const row of result.rows.filter((r) => r.filter_passed)) {
      console.log(
        `🎓 BONDED SİNYAL → $${row.token_symbol || "UNKNOWN"} | MC $${Math.round(row.market_cap).toLocaleString()} | bonded→yakalama ${row.bond_to_detection_minutes?.toFixed(1)} dk | skor ${row.score}`,
      );
    }
  }

  return result;
}

async function processBondedProfileSignals() {
  return processProfileCandidates(BONDED_SOURCE);
}

module.exports = {
  scanBondedProfiles,
  processBondedProfileSignals,
};
