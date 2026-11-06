// KONTROL GRUBU
//
// Ödemesi görülen her profil (filtreyi geçmeyenler dahil) ilk gözlem anındaki
// market verisiyle profile_candidates tablosuna yazılır ve 24 saat boyunca
// sinyallerle aynı yöntemle takip edilir. "Profil ödemesi yapılmış token" taban
// oranı ile "filtreyi geçen sinyal" performansı bu tablodan karşılaştırılır.
const { getTokenPairsBatch } = require("../api/dexscreener");
const { supabase } = require("./supabase");
const { TIMEFRAMES, OUTCOME_CAPTURE_GRACE_MS } = require("./outcomes");
const { computeExtremesUpdate } = require("./priceExtremes");
const { enqueueTokenRisk } = require("./solana/solanaTokenRisk");
const {
  OUTCOME_STATUS,
  MIN_MISSING_ATTEMPTS,
  isLiquidityRemoved,
  tokenKey,
  buildPairMap,
} = require("./outcomeStatus");

const TRACKING_WINDOW_MS = 24 * 60 * 60 * 1000;
const PAGE_SIZE = 1000;
const ID_BATCH_SIZE = 500;
const BATCH_SIZE = 30;
const BATCH_DELAY = 250;

// Aynı 24 saatlik takip hem kontrol grubuna hem de bonded sonrası sinyallere
// uygulanır; iki tablo aynı kolon düzenini kullanır.
const CANDIDATE_SOURCE = {
  table: "profile_candidates",
  outcomesTable: "profile_candidate_outcomes",
  onlyPairFound: true,
};

// Aynı profil her taramada yeniden görünür; DB'ye yalnızca ilk gözlem yazılır.
const recordedCandidateKeys = new Set();
// "candidateId:timeframe" → grace penceresinde pair'in bulunamadığı deneme sayısı.
const missingPairAttempts = new Map();

function candidateKey(chainId, tokenAddress, paymentTimestamp) {
  return `${tokenKey(chainId, tokenAddress)}:${paymentTimestamp}`;
}

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function numberOrNull(value) {
  if (value === null || value === undefined || value === "") return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

/**
 * Profilin ilk gözlemini kaydeder. Hata taramayı durdurmaz.
 */
async function recordProfileCandidate({
  chainId,
  tokenAddress,
  paymentTimestamp,
  detectedAt,
  pair = null,
  pairAgeMinutes = null,
  pairAgeAtPaymentMinutes = null,
  paymentToDetectionMinutes = null,
  filterReasons = [],
}) {
  if (!chainId || !tokenAddress || !paymentTimestamp) return;

  const key = candidateKey(chainId, tokenAddress, paymentTimestamp);
  if (recordedCandidateKeys.has(key)) return;

  const marketCap = numberOrNull(pair?.marketCap);

  const row = {
    chain_id: chainId,
    token_address: tokenAddress,
    payment_timestamp: paymentTimestamp,
    detected_at: detectedAt,
    token_name: pair?.baseToken?.name || null,
    token_symbol: pair?.baseToken?.symbol || null,
    pair_found: Boolean(pair),
    pair_address: pair?.pairAddress || null,
    dex_id: pair?.dexId || null,
    market_cap: marketCap,
    liquidity_usd: numberOrNull(pair?.liquidity?.usd),
    volume_5m: numberOrNull(pair?.volume?.m5),
    volume_1h: numberOrNull(pair?.volume?.h1),
    buys_5m: pair ? Number(pair.txns?.m5?.buys) || 0 : null,
    sells_5m: pair ? Number(pair.txns?.m5?.sells) || 0 : null,
    pair_age_minutes: pairAgeMinutes,
    pair_age_at_payment_minutes: pairAgeAtPaymentMinutes,
    payment_to_detection_minutes: paymentToDetectionMinutes,
    filter_passed: filterReasons.length === 0,
    filter_reasons: filterReasons,
    max_market_cap: marketCap,
    max_change_percent: marketCap ? 0 : null,
    min_market_cap: marketCap,
    min_change_percent: marketCap ? 0 : null,
  };

  const { data, error } = await supabase
    .from("profile_candidates")
    .upsert(row, {
      onConflict: "chain_id,token_address,payment_timestamp",
      ignoreDuplicates: true,
    })
    .select("id");

  if (error) {
    console.log(
      "⚠️ Profile candidate kaydedilemedi (database/add_measurement_tracking.sql çalıştırıldı mı?):",
      error.message,
    );
    return;
  }

  recordedCandidateKeys.add(key);

  // Risk ölçümü yalnızca yeni eklenen adaylar için, ilk gözlem anında yapılır.
  // Sinyaller de aday olarak kaydedildiği için iki grup aynı yöntemle ölçülür.
  const candidateId = data?.[0]?.id;
  if (candidateId && pair) {
    enqueueTokenRisk({ chainId, tokenAddress, candidateId });
  }
}

async function linkCandidateToSignal({
  chainId,
  tokenAddress,
  paymentTimestamp,
  signalId,
}) {
  if (!signalId || !paymentTimestamp) return;

  const { error } = await supabase
    .from("profile_candidates")
    .update({ signal_id: signalId, signal_linked_at: new Date().toISOString() })
    .eq("chain_id", chainId)
    .eq("token_address", tokenAddress)
    .eq("payment_timestamp", paymentTimestamp)
    .is("signal_id", null);

  if (error) {
    console.log("⚠️ Profile candidate sinyale bağlanamadı:", error.message);
  }
}

async function loadTrackedCandidates(now, source) {
  // Grace'in iki katı: 24h ölçümü grace sonrasında da en az bir tur görülüp
  // missed/pair_missing olarak kapatılabilsin.
  const since = new Date(
    now - TRACKING_WINDOW_MS - 2 * OUTCOME_CAPTURE_GRACE_MS,
  ).toISOString();
  const candidates = [];

  for (let from = 0; ; from += PAGE_SIZE) {
    let query = supabase
      .from(source.table)
      .select(
        "id, chain_id, token_address, detected_at, market_cap, liquidity_usd, max_market_cap, max_change_percent, min_market_cap, min_change_percent",
      );
    if (source.onlyPairFound) query = query.eq("pair_found", true);

    const { data, error } = await query
      .gt("market_cap", 0)
      .gte("detected_at", since)
      .order("detected_at", { ascending: false })
      .range(from, from + PAGE_SIZE - 1);

    if (error) throw new Error(`${source.table} query error: ${error.message}`);

    candidates.push(...(data || []));
    if (!data || data.length < PAGE_SIZE) break;
  }

  const existing = new Map();
  for (let i = 0; i < candidates.length; i += ID_BATCH_SIZE) {
    const ids = candidates.slice(i, i + ID_BATCH_SIZE).map((c) => c.id);
    const { data, error } = await supabase
      .from(source.outcomesTable)
      .select("candidate_id, timeframe")
      .in("candidate_id", ids);

    if (error) throw new Error(`Candidate outcomes query error: ${error.message}`);

    for (const row of data || []) {
      if (!existing.has(row.candidate_id)) existing.set(row.candidate_id, new Set());
      existing.get(row.candidate_id).add(row.timeframe);
    }
  }

  return candidates.map((candidate) => ({
    ...candidate,
    existingTimeframes: existing.get(candidate.id) || new Set(),
  }));
}

function outcomeRow(candidate, timeframe, status, pair = null) {
  return {
    candidate_id: candidate.id,
    timeframe: timeframe.label,
    outcome_status: status,
    market_cap: pair ? numberOrNull(pair.marketCap) : null,
    liquidity_usd: pair ? numberOrNull(pair.liquidity?.usd) : null,
    volume_5m: pair ? numberOrNull(pair.volume?.m5) : null,
    volume_1h: pair ? numberOrNull(pair.volume?.h1) : null,
  };
}

async function saveOutcomeRows(rows, source) {
  if (rows.length === 0) return;

  const { error } = await supabase
    .from(source.outcomesTable)
    .upsert(rows, { onConflict: "candidate_id,timeframe", ignoreDuplicates: true });

  if (error) throw new Error(`Candidate outcome save error: ${error.message}`);
}

async function processProfileCandidates(source = CANDIDATE_SOURCE) {
  const now = Date.now();
  const candidates = await loadTrackedCandidates(now, source);
  if (candidates.length === 0) return { tracked: 0, outcomes: 0 };

  const outcomeRows = [];
  const activeByChain = new Map();

  for (const candidate of candidates) {
    const elapsed = now - new Date(candidate.detected_at).getTime();
    candidate.pendingTimeframes = [];

    for (const timeframe of TIMEFRAMES) {
      if (elapsed < timeframe.ms || candidate.existingTimeframes.has(timeframe.label)) {
        continue;
      }

      if (elapsed > timeframe.ms + OUTCOME_CAPTURE_GRACE_MS) {
        // Grace doldu: bot çalışırken pair defalarca bulunamadıysa ölü token,
        // aksi halde ölçüm kaçırılmıştır.
        const key = `${candidate.id}:${timeframe.label}`;
        const attempts = missingPairAttempts.get(key) || 0;
        missingPairAttempts.delete(key);
        outcomeRows.push(
          outcomeRow(
            candidate,
            timeframe,
            attempts >= MIN_MISSING_ATTEMPTS
              ? OUTCOME_STATUS.PAIR_MISSING
              : OUTCOME_STATUS.MISSED,
          ),
        );
        continue;
      }

      candidate.pendingTimeframes.push(timeframe);
    }

    if (elapsed <= TRACKING_WINDOW_MS || candidate.pendingTimeframes.length > 0) {
      if (!activeByChain.has(candidate.chain_id)) activeByChain.set(candidate.chain_id, []);
      activeByChain.get(candidate.chain_id).push(candidate);
    }
  }

  let tracked = 0;

  for (const [chainId, chainCandidates] of activeByChain) {
    const addresses = [...new Set(chainCandidates.map((c) => c.token_address))];

    for (let i = 0; i < addresses.length; i += BATCH_SIZE) {
      const batch = addresses.slice(i, i + BATCH_SIZE);
      const batchKeys = new Set(batch.map((address) => tokenKey(chainId, address)));

      let pairs;
      try {
        pairs = await getTokenPairsBatch(chainId, batch);
      } catch (error) {
        // API hatası token ölümü değildir; deneme sayılmaz.
        console.log(`⚠️ Candidate batch alınamadı (${chainId}):`, error.message);
        continue;
      }

      if (!Array.isArray(pairs)) continue;
      const pairMap = buildPairMap(chainId, pairs);

      for (const candidate of chainCandidates) {
        const key = tokenKey(chainId, candidate.token_address);
        if (!batchKeys.has(key)) continue;

        const pair = pairMap.get(key);
        const currentMarketCap = Number(pair?.marketCap);

        if (!pair || !Number.isFinite(currentMarketCap) || currentMarketCap <= 0) {
          for (const timeframe of candidate.pendingTimeframes) {
            const attemptKey = `${candidate.id}:${timeframe.label}`;
            missingPairAttempts.set(attemptKey, (missingPairAttempts.get(attemptKey) || 0) + 1);
          }
          continue;
        }

        tracked++;

        const status = isLiquidityRemoved(pair.liquidity?.usd, candidate.liquidity_usd)
          ? OUTCOME_STATUS.LIQUIDITY_REMOVED
          : OUTCOME_STATUS.OK;

        for (const timeframe of candidate.pendingTimeframes) {
          missingPairAttempts.delete(`${candidate.id}:${timeframe.label}`);
          outcomeRows.push(outcomeRow(candidate, timeframe, status, pair));
        }

        const elapsed = now - new Date(candidate.detected_at).getTime();
        if (elapsed > TRACKING_WINDOW_MS) continue;

        const extremesUpdate = computeExtremesUpdate({
          entryMarketCap: candidate.market_cap,
          currentMarketCap,
          state: candidate,
        });

        if (extremesUpdate) {
          const { error } = await supabase
            .from(source.table)
            .update(extremesUpdate)
            .eq("id", candidate.id);

          if (error) {
            console.log(`⚠️ Candidate max/min güncellenemedi (${candidate.token_address}):`, error.message);
          }
        }
      }

      if (i + BATCH_SIZE < addresses.length) await wait(BATCH_DELAY);
    }
  }

  await saveOutcomeRows(outcomeRows, source);

  return { tracked, outcomes: outcomeRows.length };
}

module.exports = {
  recordProfileCandidate,
  linkCandidateToSignal,
  processProfileCandidates,
};
