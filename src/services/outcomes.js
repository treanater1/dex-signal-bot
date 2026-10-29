const { getTokenPairsBatch } = require("../api/dexscreener");
const { supabase } = require("./supabase");
const {
  OUTCOME_STATUS,
  MIN_MISSING_ATTEMPTS,
  isLiquidityRemoved,
  tokenKey,
  buildPairMap,
} = require("./outcomeStatus");

const TIMEFRAMES = [
  { label: "5m", ms: 5 * 60 * 1000 },
  { label: "15m", ms: 15 * 60 * 1000 },
  { label: "30m", ms: 30 * 60 * 1000 },
  { label: "1h", ms: 60 * 60 * 1000 },
  { label: "3h", ms: 180 * 60 * 1000 },
  { label: "6h", ms: 360 * 60 * 1000 },
  { label: "12h", ms: 12 * 60 * 60 * 1000 },
  { label: "24h", ms: 24 * 60 * 60 * 1000 },
];
const TIMEFRAME_BY_LABEL = new Map(
  TIMEFRAMES.map((timeframe) => [timeframe.label, timeframe]),
);

const BATCH_SIZE = 30;
const BATCH_DELAY = 250;
const OUTCOME_CAPTURE_GRACE_MS = 3 * 60 * 1000;

// Grace penceresinde DexScreener başarılı yanıt verdiği halde pair'in
// bulunamadığı denemeler. "signalId:timeframe" → deneme sayısı.
const missingPairAttempts = new Map();

function attemptKey(signalId, timeframeLabel) {
  return `${signalId}:${timeframeLabel}`;
}

async function saveOutcome(signal, timeframe, pair) {
  if (!pair) {
    console.log(
      `⚠️ ${signal.token_address} - ${timeframe.label}: market verisi yok`,
    );
    return;
  }

  // Filtre girişte ≥20K likidite istediği için sinyallerde düşük likidite rug'dır.
  const outcomeStatus = isLiquidityRemoved(pair.liquidity?.usd)
    ? OUTCOME_STATUS.LIQUIDITY_REMOVED
    : OUTCOME_STATUS.OK;

  const outcome = {
    signal_id: signal.id,
    timeframe: timeframe.label,
    outcome_status: outcomeStatus,

    market_cap: pair.marketCap ?? null,
    liquidity_usd: pair.liquidity?.usd || null,

    volume_5m: pair.volume?.m5 || null,
    volume_1h: pair.volume?.h1 || null,

    buys_5m: pair.txns?.m5?.buys || 0,
    sells_5m: pair.txns?.m5?.sells || 0,

    buys_1h: pair.txns?.h1?.buys || 0,
    sells_1h: pair.txns?.h1?.sells || 0,
  };

  const { error } = await supabase.from("signal_outcomes").upsert(outcome, {
    onConflict: "signal_id,timeframe",
    ignoreDuplicates: true,
  });

  if (error) {
    throw new Error(`Outcome Supabase error: ${error.message}`);
  }

  missingPairAttempts.delete(attemptKey(signal.id, timeframe.label));

  console.log(
    `📈 Outcome kaydedildi: ${signal.token_address} → ${timeframe.label}` +
      (outcomeStatus === OUTCOME_STATUS.OK ? "" : ` (${outcomeStatus})`),
  );
}

// Bot kapalıyken kaçırılan zaman dilimini güncel market verisiyle doldurmak
// performansı yapay biçimde bozar. Boş snapshot bu zaman dilimini kapatır.
// Ancak bot çalışırken pair defalarca bulunamadıysa bu kayıp veri değil,
// ölü tokendır: pair_missing olarak yazılır ve analizde -100% sayılır.
async function saveMissedOutcome(signal, timeframe) {
  const key = attemptKey(signal.id, timeframe.label);
  const attempts = missingPairAttempts.get(key) || 0;
  missingPairAttempts.delete(key);

  const outcomeStatus =
    attempts >= MIN_MISSING_ATTEMPTS
      ? OUTCOME_STATUS.PAIR_MISSING
      : OUTCOME_STATUS.MISSED;

  const { error } = await supabase.from("signal_outcomes").upsert(
    {
      signal_id: signal.id,
      timeframe: timeframe.label,
      market_cap: null,
      outcome_status: outcomeStatus,
    },
    {
      onConflict: "signal_id,timeframe",
      ignoreDuplicates: true,
    },
  );

  if (error) {
    throw new Error(`Missed outcome Supabase error: ${error.message}`);
  }

  console.log(
    outcomeStatus === OUTCOME_STATUS.PAIR_MISSING
      ? `💀 Pair kayboldu: ${signal.token_address} → ${timeframe.label}`
      : `⏭️ Outcome kaçırıldı: ${signal.token_address} → ${timeframe.label}`,
  );
}

function recordMissingPair(item) {
  for (const timeframe of item.pendingTimeframes) {
    const key = attemptKey(item.signal.id, timeframe.label);
    missingPairAttempts.set(key, (missingPairAttempts.get(key) || 0) + 1);
  }
}

// DB tarafı yalnızca zamanı gelmiş ve henüz outcome'u olmayan kayıtları
// döndürür. Böylece her dakika son 25 saatin tümünü Node'a taşımayız.
async function getDueOutcomeCandidates() {
  const { data, error } = await supabase.rpc("get_due_outcome_candidates", {
    p_capture_grace_seconds: OUTCOME_CAPTURE_GRACE_MS / 1000,
  });

  if (error) {
    throw new Error(
      `Due outcome candidates RPC error: ${error.message}. database/optimize_due_outcomes.sql dosyasını Supabase SQL Editor'da çalıştırın.`,
    );
  }

  const pendingBySignal = new Map();
  const missedOutcomes = [];

  for (const row of data || []) {
    const timeframe = TIMEFRAME_BY_LABEL.get(row.timeframe);
    if (!timeframe) continue;

    const signal = {
      id: row.signal_id,
      chain_id: row.chain_id,
      token_address: row.token_address,
    };

    if (row.is_missed) {
      missedOutcomes.push({ signal, timeframe });
      continue;
    }

    if (!pendingBySignal.has(signal.id)) {
      pendingBySignal.set(signal.id, { signal, pendingTimeframes: [] });
    }
    pendingBySignal.get(signal.id).pendingTimeframes.push(timeframe);
  }

  return {
    pendingSignals: [...pendingBySignal.values()],
    missedOutcomes,
  };
}

async function processOutcomes() {
  try {
    const { pendingSignals, missedOutcomes } = await getDueOutcomeCandidates();

    for (const { signal, timeframe } of missedOutcomes) {
      try {
        await saveMissedOutcome(signal, timeframe);
      } catch (error) {
        console.log(
          `⚠️ Kaçırılan outcome kaydedilemedi (${signal.token_address} - ${timeframe.label}):`,
          error.message,
        );
      }
    }

    if (pendingSignals.length === 0) {
      return;
    }

    console.log(`\n📊 Pending outcome signal sayısı: ${pendingSignals.length}`);

    /*
     * Signal'ları chain_id'ye göre grupla.
     *
     * Örnek:
     *
     * solana
     *   token1
     *   token2
     *   token3
     *
     * robinhood
     *   token4
     *   token5
     */
    const signalsByChain = new Map();

    for (const item of pendingSignals) {
      const chainId = item.signal.chain_id;

      if (!signalsByChain.has(chainId)) {
        signalsByChain.set(chainId, []);
      }

      signalsByChain.get(chainId).push(item);
    }

    /*
     * Her chain'i ayrı ayrı işle.
     */
    for (const [chainId, chainSignals] of signalsByChain) {
      console.log(`\n⛓ ${chainId} → ${chainSignals.length} pending signal`);

      /*
       * Aynı token birden fazla signal'da varsa
       * Dexscreener'a tekrar request atmamak için
       * token adreslerini unique hale getir.
       */
      const uniqueTokenAddresses = [
        ...new Set(chainSignals.map((item) => item.signal.token_address)),
      ];

      console.log(`🪙 Unique token: ${uniqueTokenAddresses.length}`);

      /*
       * Dexscreener maksimum 30 token/request.
       */
      for (let i = 0; i < uniqueTokenAddresses.length; i += BATCH_SIZE) {
        const tokenBatch = uniqueTokenAddresses.slice(i, i + BATCH_SIZE);

        console.log(
          `\n📡 Outcome batch: ${i + 1}-${i + tokenBatch.length}/${uniqueTokenAddresses.length}`,
        );

        let pairs = [];

        try {
          pairs = await getTokenPairsBatch(chainId, tokenBatch);

          // Boş dizi başarılı bir yanıttır: batch'teki tokenların hiçbirinin
          // pair'i kalmamış demektir. Bu durumda da kayıp denemeleri sayılır.
          if (!Array.isArray(pairs)) {
            console.log(`⚠️ ${chainId}: batch market verisi bulunamadı`);
            continue;
          }
        } catch (error) {
          console.log(
            `⚠️ ${chainId}: batch market verisi alınamadı:`,
            error.message,
          );

          continue;
        }

        /*
         * Token adresi → pair
         *
         * Aynı token için en yüksek likiditeli pair'i tutuyoruz.
         */
        // EVM adresleri büyük/küçük harf farkıyla dönebilir; tokenKey normalize eder.
        const pairMap = buildPairMap(chainId, pairs);

        /*
         * Bu batch içindeki signal'ları işle.
         */
        for (const item of chainSignals) {
          const signal = item.signal;

          const tokenAddress = signal.token_address;

          /*
           * Bu signal başka batch'e aitse atla.
           */
          if (!tokenBatch.includes(tokenAddress)) {
            continue;
          }

          const pair = pairMap.get(tokenKey(chainId, tokenAddress));

          if (!pair) {
            console.log(`⚠️ ${tokenAddress}: batch içinde market verisi yok`);
            recordMissingPair(item);

            continue;
          }

          const currentMarketCap = Number(pair.marketCap);

          if (!Number.isFinite(currentMarketCap) || currentMarketCap <= 0) {
            recordMissingPair(item);
            continue;
          }

          console.log(`\n🔎 Outcome kontrolü: ${tokenAddress}`);

          console.log(
            `📋 Bekleyen timeframe: ${item.pendingTimeframes
              .map((timeframe) => timeframe.label)
              .join(", ")}`,
          );

          /*
           * Aynı pair verisini signal'ın
           * bekleyen bütün timeframe'lerinde kullan.
           */
          for (const timeframe of item.pendingTimeframes) {
            try {
              await saveOutcome(signal, timeframe, pair);
            } catch (error) {
              console.log(
                `⚠️ Outcome hatası (${tokenAddress} - ${timeframe.label}):`,
                error.message,
              );
            }
          }
        }

        /*
         * Batch'ler arasında küçük bekleme.
         * 429 riskini azaltır.
         */
        if (i + BATCH_SIZE < uniqueTokenAddresses.length) {
          await new Promise((resolve) => setTimeout(resolve, BATCH_DELAY));
        }
      }
    }
  } catch (error) {
    console.log("❌ Outcome sistemi hatası:", error.message);
  }
}

module.exports = {
  TIMEFRAMES,
  OUTCOME_CAPTURE_GRACE_MS,
  processOutcomes,
};
