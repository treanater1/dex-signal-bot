const {
  getLatestTokenProfiles,
  getPaidOrders,
  getTokenPairs,
  getTokenPairsBatch,
  selectBestPair,
} = require("./api/dexscreener");

const { testSolanaWallet } = require("./services/solana/solanaWallet");

const {
  executeRealBuy,
  inspectSignalBuySafety,
  sendSignalSafetyWarning,
} = require("./services/realTrading");
const { deleteExpiredTradeLogs, logTrade } = require("./services/tradeLogger");

const { processRealPositions } = require("./services/positionTracker");
const { executeSolanaSell } = require("./services/solana/solanaSell");

const {
  saveSignal,
  findExistingSignalByToken,
  hasRecentDuplicateToken,
  supabase,
} = require("./services/supabase");

const { getActiveSignals, checkAndSaveUpdate } = require("./services/updates");
const { processOutcomes } = require("./services/outcomes");
const { computeExtremesUpdate } = require("./services/priceExtremes");
const {
  recordProfileCandidate,
  linkCandidateToSignal,
  processProfileCandidates,
} = require("./services/profileCandidates");
const {
  publishLeaderboard,
  startLeaderboardCallbackPolling,
} = require("./services/leaderboard");
const { publishAdaptiveAnalyzerCard } = require("./services/adaptiveAnalyzerCard");

const { sendTelegramMessage } = require("./services/telegram");
const { checkFilters } = require("./services/filter");
const {
  scanBondedProfiles,
  processBondedProfileSignals,
} = require("./services/bondedProfileSignals");
const { calculateScore } = require("./services/scoring");
const { getAdaptiveModel } = require("./services/adaptiveModel");
const { calculateMultiTimeframeAdaptiveScore } = require("./services/adaptiveScorer");
const { backfillAdaptiveScores } = require("./services/adaptiveScoreBackfill");
const {
  openPaperPosition,
  processPaperPositions,
} = require("./services/paperTrading");
const {
  openUserPaperPositionsForSignal,
  processUserPaperPositions,
} = require("./services/userStrategyPaperTrading");
const { processShadowStrategyEvaluations } = require("./services/shadowStrategies");
const {
  enrichSolanaSignal,
  processSolanaSignalSnapshots,
} = require("./services/solana/solanaSignalEnrichment");

// ============================================================
// SCAN LOCK
// ============================================================

let profileScanRunning = false;
let outcomeProcessing = false;
let leaderboardProcessing = false;
let adaptiveAnalyzerCardProcessing = false;
let adaptiveScoreBackfillRunning = false;
let solanaSnapshotProcessing = false;
let profileCandidateProcessing = false;

const SIGNAL_SAFETY_WARNING_ENABLED =
  String(process.env.SIGNAL_SAFETY_WARNING_ENABLED ?? "true").toLowerCase() ===
  "true";

// ============================================================
// HELPERS
// ============================================================

function formatNumber(value) {
  if (value === null || value === undefined) {
    return "N/A";
  }

  if (value >= 1_000_000_000) {
    return `${(value / 1_000_000_000).toFixed(2)}B`;
  }

  if (value >= 1_000_000) {
    return `${(value / 1_000_000).toFixed(2)}M`;
  }

  if (value >= 1_000) {
    return `${(value / 1_000).toFixed(2)}K`;
  }

  return Number(value).toFixed(2);
}

function formatDuration(minutes) {
  if (minutes === null || minutes === undefined || Number.isNaN(minutes)) {
    return "N/A";
  }

  if (minutes < 0) {
    return `-${formatDuration(Math.abs(minutes))}`;
  }

  if (minutes < 1) {
    return `${Math.round(minutes * 60)}s`;
  }

  if (minutes < 60) {
    return `${Math.round(minutes)}m`;
  }

  const hours = Math.floor(minutes / 60);
  const remainingMinutes = Math.round(minutes % 60);

  if (hours < 24) {
    return remainingMinutes > 0
      ? `${hours}h ${remainingMinutes}m`
      : `${hours}h`;
  }

  const days = Math.floor(hours / 24);
  const remainingHours = hours % 24;

  return remainingHours > 0 ? `${days}d ${remainingHours}h` : `${days}d`;
}

function formatTime(date) {
  if (!date) {
    return "N/A";
  }

  return date.toLocaleTimeString("tr-TR", {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function tokenLookupKey(chainId, tokenAddress) {
  if (!chainId || !tokenAddress) {
    return null;
  }

  if (chainId === "solana") {
    return `${chainId}:${tokenAddress}`;
  }

  return `${chainId}:${String(tokenAddress).toLowerCase()}`;
}

function getGmgnChain(chainId) {
  return chainId === "solana" ? "sol" : chainId;
}

function getDexScreenerUrl(chainId, pair, tokenAddress) {
  if (pair?.url) {
    return pair.url;
  }

  const marketId = pair?.pairAddress || tokenAddress;

  return `https://dexscreener.com/${chainId}/${marketId}`;
}

function getTelegramMilestonePresentation(updateType) {
  const level =
    updateType === "2x"
      ? 100
      : Number(String(updateType || "").replace(/^\+|%$/g, ""));

  if (level === 50) {
    return { emoji: "📈", title: "WHIZPER +50%" };
  }

  if (Number.isFinite(level) && level >= 100 && level % 100 === 0) {
    return {
      emoji: level >= 200 ? "🚀" : "🔥",
      title: `WHIZPER ${level / 100 + 1}X`,
    };
  }

  return null;
}

// ============================================================
// MAIN
// ============================================================

async function main() {
  if (profileScanRunning) {
    console.log("⏭️ Önceki WHIZPER scan hâlâ devam ediyor.");
    return;
  }

  profileScanRunning = true;

  const scanStartedAt = new Date();

  console.log(`\n🔄 WHIZPER SCAN STARTED: ${formatTime(scanStartedAt)}`);

  try {
    // ========================================================
    // 1. LATEST TOKEN PROFILES
    // ========================================================

    let profiles = [];

    try {
      profiles = await getLatestTokenProfiles();
    } catch (error) {
      console.log("❌ Latest token profiles alınamadı:", error.message);

      return;
    }

    const seenProfileTokens = new Set();
    const filteredProfiles = profiles.filter((profile) => {
      if (
        profile.chainId !== "solana" &&
        profile.chainId !== "robinhood"
      ) {
        return false;
      }

      const profileKey = tokenLookupKey(
        profile.chainId,
        profile.tokenAddress
      );

      if (!profileKey || seenProfileTokens.has(profileKey)) {
        return false;
      }

      seenProfileTokens.add(profileKey);
      return true;
    });

    console.log(
      `📋 Solana + Robinhood profil sayısı: ${filteredProfiles.length}`
    );

    // ========================================================
    // 2. NEW PROFILE SCAN
    // ========================================================

    for (const profile of filteredProfiles) {
      try {
        // ----------------------------------------------------
        // PROFILE CHECK
        // ----------------------------------------------------

        const profileCheckAt = new Date();

        console.log(
          `\n🔎 Profile check: ${formatTime(profileCheckAt)} → ${
            profile.tokenAddress
          }`
        );

        // ----------------------------------------------------
        // PAID ORDERS
        // ----------------------------------------------------

        const result = await getPaidOrders(
          profile.chainId,
          profile.tokenAddress
        );

        const paidOrderFoundAt = new Date();

        console.log(
          `💰 Paid order response: ${formatTime(paidOrderFoundAt)} → ${
            profile.tokenAddress
          }`
        );

        const orders = result.orders || [];

        const profileOrder = orders
          .filter(
            (order) =>
              order?.type === "tokenProfile" &&
              Number.isFinite(Number(order?.paymentTimestamp)) &&
              !["cancelled", "rejected"].includes(order?.status)
          )
          .sort(
            (left, right) =>
              Number(right.paymentTimestamp || 0) -
              Number(left.paymentTimestamp || 0)
          )[0];

        if (!profileOrder) {
          console.log(
            "⏭️ Geçerli tokenProfile ödemesi bulunamadı; sinyal atlandı."
          );
          continue;
        }

        // Aynı adres son 24 saat içinde tekrar görünürse ikinci bir
        // Telegram/signal kaydı açılmaz.
        try {
          const existingTokenSignal = await findExistingSignalByToken({
            chainId: profile.chainId,
            tokenAddress: profile.tokenAddress,
          });

          if (existingTokenSignal) {
            console.log("♻️ Aynı token için mevcut signal bulundu; atlandı.");
            console.log("Token:", profile.tokenAddress);
            console.log(
              "Son 24 saatteki detection:",
              existingTokenSignal.detected_at || existingTokenSignal.created_at
            );
            continue;
          }
        } catch (error) {
          console.log("⚠️ Token duplicate kontrolü başarısız:", error.message);
          continue;
        }

        // ----------------------------------------------------
        // WHIZPER DETECTION
        // ----------------------------------------------------

        const profileDetectedAt = new Date();

        console.log(
          `👀 Profile discovered: ${formatTime(profileDetectedAt)} → ${
            profile.tokenAddress
          }`
        );

        const detectedAt = profileDetectedAt;

        // ----------------------------------------------------
        // TOKEN MARKET DATA
        // ----------------------------------------------------

        // Kontrol grubu kaydı: ödemesi görülen her profil, sinyal olsun
        // olmasın, ilk gözlem anıyla profile_candidates'e yazılır.
        const candidateBase = {
          chainId: profile.chainId,
          tokenAddress: profile.tokenAddress,
          paymentTimestamp: new Date(
            Number(profileOrder.paymentTimestamp)
          ).toISOString(),
          detectedAt: detectedAt.toISOString(),
          paymentToDetectionMinutes:
            (detectedAt.getTime() - Number(profileOrder.paymentTimestamp)) /
            60000,
        };

        const pairs = await getTokenPairs(
          profile.chainId,
          profile.tokenAddress
        );

        if (!pairs || pairs.length === 0) {
          console.log("⚠️ Market verisi bulunamadı.");
          await recordProfileCandidate({
            ...candidateBase,
            filterReasons: ["no_pair"],
          });

          continue;
        }

        const pair = selectBestPair(
          pairs,
          profile.chainId,
          profile.tokenAddress,
        );

        if (!pair) {
          console.log("⚠️ Uygun market pair'i bulunamadı.");
          await recordProfileCandidate({
            ...candidateBase,
            filterReasons: ["no_pair"],
          });
          continue;
        }

        const dexScreenerUrl = getDexScreenerUrl(
          profile.chainId,
          pair,
          profile.tokenAddress
        );

        const tokenName = pair.baseToken?.name || null;

        const tokenSymbol = pair.baseToken?.symbol || null;

        // ----------------------------------------------------
        // MARKET METRICS
        // ----------------------------------------------------

        const buys5m = pair.txns?.m5?.buys || 0;

        const sells5m = pair.txns?.m5?.sells || 0;

        const buys1h = pair.txns?.h1?.buys || 0;

        const sells1h = pair.txns?.h1?.sells || 0;

        const buys24h = pair.txns?.h24?.buys || 0;

        const sells24h = pair.txns?.h24?.sells || 0;

        // ----------------------------------------------------
        // TIMING
        // ----------------------------------------------------

        const pairCreatedAt = pair.pairCreatedAt
          ? new Date(pair.pairCreatedAt)
          : null;

        const paymentTimestamp = profileOrder.paymentTimestamp
          ? new Date(Number(profileOrder.paymentTimestamp))
          : null;

        const pairAgeMinutes = pairCreatedAt
          ? (detectedAt.getTime() - pairCreatedAt.getTime()) / 60000
          : null;

        const pairAgeAtPaymentMinutes =
          pairCreatedAt && paymentTimestamp
            ? (paymentTimestamp.getTime() - pairCreatedAt.getTime()) / 60000
            : null;

        const paymentToDetectionMinutes = paymentTimestamp
          ? (detectedAt.getTime() - paymentTimestamp.getTime()) / 60000
          : null;

        // ----------------------------------------------------
        // FILTER
        // ----------------------------------------------------

        const filterResult = checkFilters({
          marketCap: pair.marketCap || null,

          liquidity: pair.liquidity?.usd || null,

          volume5m: pair.volume?.m5 || null,

          volume1h: pair.volume?.h1 || null,

          // volume15m: volumeMomentum.volume15m,

          // volume15mGrowth: volumeMomentum.volumeGrowth,

          buys5m,
          sells5m,

          pairAgeMinutes,

          pairToPaidMinutes: pairAgeAtPaymentMinutes,

          paymentToDetectionMinutes,

          tokenName,

          tokenSymbol,
        });

        const candidateWithMarket = {
          ...candidateBase,
          pair,
          pairAgeMinutes,
          pairAgeAtPaymentMinutes,
        };

        if (!filterResult.passed) {
          await recordProfileCandidate({
            ...candidateWithMarket,
            filterReasons: filterResult.reasons,
          });

          console.log("❌ FILTERED");

          console.log("Token:", profile.tokenAddress);

          console.log("Reasons:", filterResult.reasons.join(", "));

          console.log(
            "Pair Age:",
            pairAgeMinutes !== null ? `${pairAgeMinutes.toFixed(1)} min` : "N/A"
          );

          console.log(
            "Pair → Paid:",
            pairAgeAtPaymentMinutes !== null
              ? `${pairAgeAtPaymentMinutes.toFixed(1)} min`
              : "N/A"
          );

          continue;
        }

        // İsim/sembol duplicate kontrolü yalnızca tüm filtreleri geçen
        // adaylarda yapılır. Elenen profiller için gereksiz DB trafiği oluşmaz.
        try {
          const duplicateSignal = await hasRecentDuplicateToken({
            tokenName,
            tokenSymbol,
            tokenAddress: profile.tokenAddress,
          });

          if (duplicateSignal) {
            console.log("🚫 DUPLICATE TOKEN");
            console.log("Token:", profile.tokenAddress);
            console.log("Name:", tokenName || "N/A");
            console.log("Symbol:", tokenSymbol || "N/A");
            console.log("Önceki token:", duplicateSignal.token_address);
            console.log("Önceki signal:", duplicateSignal.created_at);
            await recordProfileCandidate({
              ...candidateWithMarket,
              filterReasons: ["duplicate_name"],
            });
            continue;
          }
        } catch (error) {
          console.log("⚠️ Duplicate token kontrolü başarısız:", error.message);
        }

        await recordProfileCandidate({
          ...candidateWithMarket,
          filterReasons: [],
        });

        // ----------------------------------------------------
        // FILTER PASSED
        // ----------------------------------------------------

        const filterPassedAt = new Date();

        console.log(
          `✅ FILTER PASSED: ${formatTime(filterPassedAt)} → ${
            profile.tokenAddress
          }`
        );

        // ----------------------------------------------------
        // SCORE
        // ----------------------------------------------------

        const scoreData = calculateScore({
          chainId: profile.chainId,

          pairAgeMinutes,

          marketCap: pair.marketCap || null,

          liquidity: pair.liquidity?.usd || null,

          volume5m: pair.volume?.m5 || null,

          volume1h: pair.volume?.h1 || null,
        });

        const buyThreshold =
          profile.chainId === "solana"
            ? 40
            : profile.chainId === "robinhood"
            ? 53
            : Infinity;

        const paymentDetectionEligible =
          paymentToDetectionMinutes !== null &&
          paymentToDetectionMinutes >= 0 &&
          paymentToDetectionMinutes <= 8;

        if (!paymentDetectionEligible) {
          console.log(
            `⏭️ BUY ATLANDI → Payment → Detection süresi 8 dakikayı aşıyor: ${
              paymentToDetectionMinutes !== null
                ? `${paymentToDetectionMinutes.toFixed(2)} dk`
                : "N/A"
            }`
          );
        }

        const wouldBuy =
          scoreData.score >= buyThreshold && paymentDetectionEligible;

        // ----------------------------------------------------
        // SIGNAL DATA
        // ----------------------------------------------------

        const signalData = {
          chain_id: profile.chainId,

          token_address: profile.tokenAddress,

          event_type: profileOrder.type,

          token_name: tokenName,

          token_symbol: tokenSymbol,

          event_status: profileOrder.status,

          payment_timestamp: profileOrder.paymentTimestamp
            ? new Date(Number(profileOrder.paymentTimestamp)).toISOString()
            : null,

          detected_at: detectedAt.toISOString(),

          market_cap: pair.marketCap || null,

          liquidity_usd: pair.liquidity?.usd || null,

          volume_5m: pair.volume?.m5 || null,

          volume_1h: pair.volume?.h1 || null,

          volume_6h: pair.volume?.h6 || null,

          volume_24h: pair.volume?.h24 || null,

          buys_5m: buys5m,

          sells_5m: sells5m,

          buys_1h: buys1h,

          sells_1h: sells1h,

          buys_24h: buys24h,

          sells_24h: sells24h,

          pair_created_at: pair.pairCreatedAt
            ? new Date(pair.pairCreatedAt).toISOString()
            : null,

          score: scoreData.score,

          pair_age_score: scoreData.pair_age_score,

          market_cap_score: scoreData.market_cap_score,

          liquidity_score: scoreData.liquidity_score,

          volume_5m_score: scoreData.volume_5m_score,

          volume_1h_score: scoreData.volume_1h_score,

          pair_age_at_payment_minutes: pairAgeAtPaymentMinutes,

          payment_to_detection_minutes: paymentToDetectionMinutes,

          max_market_cap: Number(pair.marketCap),
          max_change_percent: 0,
          min_market_cap: Number(pair.marketCap),
          min_change_percent: 0,
        };

        // Adaptif skor şu anda yalnızca bilgilendirme amaçlıdır;
        // mevcut filtre ve alım kararını değiştirmez.
        let adaptiveScoreData;

        try {
          const { historicalProfile } = await getAdaptiveModel();

          adaptiveScoreData = calculateMultiTimeframeAdaptiveScore(
            signalData,
            historicalProfile
          );

        } catch (error) {
          adaptiveScoreData = {
            score: null,
            reliable: false,
            reason: error.message,
          };

          console.log("⚠️ Adaptive score hesaplanamadı:", error.message);

        }

        const adaptiveScoreText = adaptiveScoreData.reliable
          ? String(adaptiveScoreData.score) +
            "/100 (+50% / 24h | " +
            adaptiveScoreData.chainId +
            " n=" +
            adaptiveScoreData.sample +
            ")"
          : "N/A — Insufficient reliable historical data.";

        // Bu skor sinyal anında, o andaki adaptif model ile üretilir.
        signalData.adaptive_score = adaptiveScoreData.reliable
          ? adaptiveScoreData.score
          : null;
        signalData.adaptive_score_calculated_at = new Date().toISOString();
        signalData.adaptive_score_backfilled = false;
        signalData.adaptive_model_version = adaptiveScoreData.reliable
          ? adaptiveScoreData.modelVersion
          : null;
        signalData.adaptive_model_trained_through_at = adaptiveScoreData.reliable
          ? adaptiveScoreData.trainedThroughAt
          : null;
        signalData.adaptive_score_target = adaptiveScoreData.reliable
          ? adaptiveScoreData.target
          : null;

        // ----------------------------------------------------
        // SAVE SIGNAL
        // ----------------------------------------------------

        const savedSignal = await saveSignal(signalData);

        if (!savedSignal) {
          console.log("♻️ Signal zaten kayıtlı.");

          continue;
        }

        const signalSavedAt = new Date();

        console.log(
          `💾 SIGNAL SAVED: ${formatTime(signalSavedAt)} → $${
            tokenSymbol || "UNKNOWN"
          }`
        );

        console.log(`⭐ WHIZPER SCORE: ${scoreData.score}/100`);

        await linkCandidateToSignal({
          chainId: profile.chainId,
          tokenAddress: profile.tokenAddress,
          paymentTimestamp: candidateBase.paymentTimestamp,
          signalId: savedSignal.id,
        });

        // Solana zincir verisini tarama döngüsünü bekletmeden arka planda
        // kaydet. Dashboard bu veriyi solana_signal_enrichment tablosundan okur.
        if (profile.chainId === "solana") {
          enrichSolanaSignal({
            signalId: savedSignal.id,
            chainId: profile.chainId,
            tokenAddress: profile.tokenAddress,
            tokenSymbol,
          }).catch((error) => {
            console.log(
              `⚠️ Helius enrichment başarısız (${profile.tokenAddress}):`,
              error.message,
            );
          });
        }

        // Kullanıcının kaydettiği aktif filtreler yalnızca Whizper'ın bu
        // kaydedilmiş sinyal anı verisi üzerinde çalışır.
        try {
          const userPaperResult = await openUserPaperPositionsForSignal({
            ...signalData,
            id: savedSignal.id,
          });
          if (userPaperResult.opened > 0) {
            console.log(
              `👤 USER PAPER BUY → ${userPaperResult.opened}/${userPaperResult.matched} strategy`,
            );
          }
        } catch (error) {
          console.log("⚠️ Kullanıcı paper stratejileri çalıştırılamadı:", error.message);
        }

        // Global paper trade yalnızca Solana 2x+ deney profilini geçen
        // yeni sinyaller için açılır. Kullanıcı stratejileri ayrı çalışır.
        try {
          await openPaperPosition({
            signalId: savedSignal.id,
            chainId: profile.chainId,
            tokenAddress: profile.tokenAddress,
            tokenSymbol,
            entryMarketCap: Number(pair.marketCap),
            whizperScore: scoreData.score,
            liquidity: Number(pair.liquidity?.usd),
            volume5m: Number(pair.volume?.m5),
            volume1h: Number(pair.volume?.h1),
            buys5m,
            sells5m,
            pairAgeAtPaymentMinutes,
            paymentToDetectionMinutes,
          });
        } catch (error) {
          console.log("⚠️ Paper position açılamadı:", error.message);
        }

        // ----------------------------------------------------
        // SIGNAL SAFETY WARNING (NO REAL BUY REQUIRED)
        // ----------------------------------------------------

        if (
          SIGNAL_SAFETY_WARNING_ENABLED &&
          profile.chainId === "robinhood"
        ) {
          try {
            const safetyResult = await inspectSignalBuySafety({
              chainId: profile.chainId,
              tokenAddress: profile.tokenAddress,
              tokenSymbol,
            });

            if (safetyResult && !safetyResult.passed) {
              await sendSignalSafetyWarning({
                chainId: profile.chainId,
                tokenAddress: profile.tokenAddress,
                tokenSymbol,
                warning:
                  safetyResult.warning ||
                  "The sell quote did not meet safety requirements.",
                tradeAmountUsd: safetyResult.tradeAmountUsd,
                expectedSellUsd: safetyResult.expectedSellUsd,
                minimumSellUsd: safetyResult.minimumSellUsd,
                sellLossPercent: safetyResult.sellLossPercent,
              });
            }
          } catch (error) {
            // Ağ/sağlayıcı hataları token riski değildir; kanala uyarı gönderilmez.
            console.log(
              "⚠️ Signal safety kontrolü tamamlanamadı → $" +
                (tokenSymbol || "UNKNOWN") +
                ": " +
                error.message
            );
          }
        }

        // ----------------------------------------------------
        // REAL TRADE
        // ----------------------------------------------------

        // Otomatik Robinhood ve Solana alımları kullanıcı isteğiyle devre dışı.
        // Blok silinmedi; yeniden etkinleştirmek için yorumdan çıkarılabilir.
        /*
        if (wouldBuy) {
          if (profile.chainId === "robinhood" || profile.chainId === "solana") {
            try {
              const realTrade = await executeRealBuy({
                chainId: profile.chainId,

                tokenAddress: profile.tokenAddress,

                tokenSymbol,

                signalId: savedSignal.id,

                signalCreatedAt: savedSignal.created_at,

                score: scoreData.score,

                entryMarketCap: pair.marketCap,
              });

              if (realTrade?.dryRun) {
                console.log(
                  `🟡 REAL BUY DRY RUN → $${tokenSymbol || "UNKNOWN"}`
                );

                console.log("Quoted buy amount:", realTrade.buyAmount);
              } else if (realTrade?.success) {
                console.log(
                  `🚀 REAL BUY SUCCESS → $${tokenSymbol || "UNKNOWN"}`
                );

                console.log("TX:", realTrade.transactionHash);
              } else {
                console.log(
                  `⚪ REAL BUY gerçekleşmedi → $${tokenSymbol || "UNKNOWN"}`
                );
              }
            } catch (error) {
              console.log(
                `❌ REAL BUY BAŞARISIZ → $${tokenSymbol || "UNKNOWN"}`
              );

              console.log("Hata:", error.message);
            }
          }
        }
        */

        // ============================================================
        // TELEGRAM
        // ============================================================

        const telegramMessage = `
🚨 <b>WHIZPER SIGNAL</b>

⛓ Chain: ${profile.chainId}
🪙 Token: <b>$${pair.baseToken?.symbol || "UNKNOWN"}</b>
📍 Address: <code>${profile.tokenAddress}</code>

⭐ <b>WHIZPER SCORE: ${scoreData.score}/100</b>
🧠 <b>ADAPTIVE SCORE: ${adaptiveScoreText}</b>

💰 <b>Paid Order</b>
Type: ${profileOrder.type}
Status: ${profileOrder.status}

📊 <b>Market</b>
Market Cap: $${formatNumber(pair.marketCap)}
Liquidity: $${formatNumber(pair.liquidity?.usd)}
Volume 5m: $${formatNumber(pair.volume?.m5)}
Volume 1h: $${formatNumber(pair.volume?.h1)}

⏱️ <b>Timing</b>

Pair Age: ${pairAgeMinutes !== null ? formatDuration(pairAgeMinutes) : "N/A"}

Pair Age at Payment: ${
          pairAgeAtPaymentMinutes !== null
            ? formatDuration(pairAgeAtPaymentMinutes)
            : "N/A"
        }

Payment → Detection: ${
          paymentToDetectionMinutes !== null
            ? formatDuration(paymentToDetectionMinutes)
            : "N/A"
        }

🕐 <b>Event Times</b>

Pair Created: ${pairCreatedAt ? formatTime(pairCreatedAt) : "N/A"}

Profile Payment: ${paymentTimestamp ? formatTime(paymentTimestamp) : "N/A"}

Whizper First Detected: ${formatTime(detectedAt)}

Filter Passed: ${formatTime(filterPassedAt)}

Signal Saved: ${formatTime(signalSavedAt)}

🏆 <b>Score Breakdown</b>

Pair Age: ${scoreData.pair_age_score}/25

Market Cap: ${scoreData.market_cap_score}/15

Liquidity: ${scoreData.liquidity_score}/25

Volume 5m: ${scoreData.volume_5m_score}/10

Volume 1h: ${scoreData.volume_1h_score}/10

🔗 <a href="https://gmgn.ai/${getGmgnChain(profile.chainId)}/token/${
          profile.tokenAddress
        }">GMGN</a>
🔗 <a href="${dexScreenerUrl}">DEXSCREENER</a>

`;

        console.log("📱 Telegram gönderiliyor...");

        try {
          // Mevcut kişisel Telegram
          const telegramResult = await sendTelegramMessage(telegramMessage);

          // Ek olarak kanal
          const channelTelegramResult = await sendTelegramMessage(
            telegramMessage,
            {
            chatId: process.env.TELEGRAM_SIGNAL_CHAT_ID,
            }
          );

          const telegramMessageId = telegramResult?.result?.message_id || null;
          const channelTelegramMessageId =
            channelTelegramResult?.result?.message_id || null;

          console.log(
            "✅ Telegram bildirimi gönderildi. Message ID:",
            telegramMessageId
          );

          if (savedSignal?.id && (telegramMessageId || channelTelegramMessageId)) {
            const { error } = await supabase
              .from("signals")
              .update({
                ...(telegramMessageId
                  ? { telegram_message_id: telegramMessageId }
                  : {}),
                ...(channelTelegramMessageId
                  ? {
                      telegram_channel_message_id: channelTelegramMessageId,
                    }
                  : {}),
              })
              .eq("id", savedSignal.id);

            if (error) {
              console.log(
                "❌ Telegram message ID kaydedilemedi:",
                error.message
              );
            } else {
              console.log(
                "💾 Telegram message ID kaydedildi:",
                telegramMessageId
              );
            }
          }
        } catch (error) {
          console.log("❌ Telegram gönderim hatası:", error.message);
        }

        // ----------------------------------------------------
        // MARKET LOG
        // ----------------------------------------------------

        console.log("\n📊 MARKET DATA");

        console.log("Token:", `$${tokenSymbol || "UNKNOWN"}`);

        console.log("Market Cap:", formatNumber(pair.marketCap));

        console.log("Liquidity:", formatNumber(pair.liquidity?.usd));

        console.log("Volume 5m:", formatNumber(pair.volume?.m5));

        console.log("Volume 1h:", formatNumber(pair.volume?.h1));

        console.log("Score:", `${scoreData.score}/100`);

        console.log(
          "Pair Age:",
          pairAgeMinutes !== null ? `${pairAgeMinutes.toFixed(1)} min` : "N/A"
        );

        console.log(
          "Payment → Detection:",
          paymentToDetectionMinutes !== null
            ? `${paymentToDetectionMinutes.toFixed(1)} min`
            : "N/A"
        );
      } catch (error) {
        console.log(
          `⚠️ ${profile.tokenAddress} kontrol edilemedi:`,
          error.message
        );
      }
    }

    // ========================================================
    // 3. REAL POSITIONS
    // ========================================================

    console.log("\n==============================");

    console.log("🔄 REAL POSITIONS UPDATE");

    console.log("==============================");

    try {
      await processRealPositions();
    } catch (error) {
      console.log("❌ Real positions güncellenemedi:", error.message);
    }

    // ========================================================
    // 3.5 PAPER POSITIONS
    // ========================================================

    try {
      await processPaperPositions();
    } catch (error) {
      console.log("❌ Paper positions güncellenemedi:", error.message);
    }

    try {
      await processUserPaperPositions();
    } catch (error) {
      console.log("❌ Kullanıcı paper position'ları güncellenemedi:", error.message);
    }

    try {
      await processShadowStrategyEvaluations();
    } catch (error) {
      console.log("❌ Paper strategy shadow güncellenemedi:", error.message);
    }

    // ========================================================
    // 4. ACTIVE SIGNALS
    // ========================================================

    const activeSignals = await getActiveSignals();

    console.log(`\n📡 Aktif signal sayısı: ${activeSignals.length}`);

    // ========================================================
    // 5. ACTIVE SIGNALS - GROUP BY CHAIN
    // ========================================================

    const signalsByChain = new Map();

    for (const signal of activeSignals) {
      if (!signal.chain_id || !signal.token_address) {
        continue;
      }

      if (!signalsByChain.has(signal.chain_id)) {
        signalsByChain.set(signal.chain_id, []);
      }

      signalsByChain.get(signal.chain_id).push(signal);
    }

    // ========================================================
    // 6. ACTIVE SIGNALS - BATCH MARKET DATA
    // ========================================================

    const pairMap = new Map();

    const BATCH_SIZE = 30;
    const BATCH_DELAY = 250;

    for (const [chainId, signals] of signalsByChain) {
      const uniqueAddresses = [
        ...new Set(signals.map((signal) => signal.token_address)),
      ];

      console.log(`\n📦 ${chainId}: ${uniqueAddresses.length} aktif token`);

      for (let i = 0; i < uniqueAddresses.length; i += BATCH_SIZE) {
        const batch = uniqueAddresses.slice(i, i + BATCH_SIZE);

        console.log(
          `🔎 ${chainId} batch ${Math.floor(i / BATCH_SIZE) + 1} → ${
            batch.length
          } token`
        );

        try {
          const pairs = await getTokenPairsBatch(chainId, batch);

          if (Array.isArray(pairs)) {
            for (const pair of pairs) {
              const tokenAddress = pair.baseToken?.address;

              if (!tokenAddress) {
                continue;
              }

              const key = tokenLookupKey(chainId, tokenAddress);

              if (!key) {
                continue;
              }

              const existing = pairMap.get(key);
              const pairLiquidity = Number(pair.liquidity?.usd) || 0;
              const existingLiquidity = Number(existing?.liquidity?.usd) || 0;

              if (!existing || pairLiquidity > existingLiquidity) {
                pairMap.set(key, pair);
              }
            }
          }

          console.log(
            `✅ ${chainId} batch tamamlandı → ${
              Array.isArray(pairs) ? pairs.length : 0
            } pair`
          );
        } catch (error) {
          console.log(`❌ ${chainId} batch hatası:`, error.message);
        }

        if (i + BATCH_SIZE < uniqueAddresses.length) {
          await sleep(BATCH_DELAY);
        }
      }
    }

    // ========================================================
    // 7. ACTIVE SIGNALS UPDATE CHECK
    // ========================================================

    for (const signal of activeSignals) {
      try {
        const key = tokenLookupKey(signal.chain_id, signal.token_address);

        const pair = pairMap.get(key);

        if (!pair) {
          continue;
        }

        const currentMarketCap = pair.marketCap ?? pair.fdv ?? null;

        if (currentMarketCap === null) {
          continue;
        }

        // ==========================================
        // MAX PERFORMANCE
        // ==========================================

        // Zirvenin yanında dip ve zirveden önceki en derin düşüş de tutulur;
        // aksi halde "2x yaptı" sonucu stop-loss'a takılan tokenları da sayar.
        const extremesUpdate = computeExtremesUpdate({
          entryMarketCap: signal.market_cap,
          currentMarketCap,
          state: signal,
        });

        if (extremesUpdate) {
          const { error } = await supabase
            .from("signals")
            .update(extremesUpdate)
            .eq("id", signal.id);

          if (error) {
            console.log(
              `❌ MAX/MIN MCAP UPDATE HATASI → ${signal.token_address}:`,
              error.message
            );
          } else {
            Object.assign(signal, extremesUpdate);

            if (extremesUpdate.max_reached_at) {
              console.log(
                `📈 MAX MCAP → ${
                  signal.token_symbol || signal.token_address
                } | ` +
                  `$${extremesUpdate.max_market_cap.toLocaleString()} | ` +
                  `+${extremesUpdate.max_change_percent.toFixed(2)}% | ` +
                  `zirve öncesi dip ${extremesUpdate.max_drawdown_before_peak_percent.toFixed(2)}%`
              );
            }
          }
        }

        const updates = await checkAndSaveUpdate({
          signal,
          currentMarketCap,
        });

        for (const update of updates) {
          // ==========================================
          // TELEGRAM MILESTONE BİLDİRİMLERİ
          // ==========================================

          const milestonePresentation = getTelegramMilestonePresentation(
            update.update_type
          );

          // 15m ve +150% / +250% gibi ara kayıtlar Telegram'a gönderilmez.
          if (!milestonePresentation) {
            console.log(
              `📊 ${signal.token_symbol || signal.token_address} → ${
                update.update_type
              } kaydedildi, Telegram gönderilmedi.`
            );

            continue;
          }

          const { emoji, title } = milestonePresentation;

          // mevcut telegramMessage kodun buradan devam edecek...

          const telegramMessage = `
${emoji} <b>${title}</b>

⛓ Chain: ${signal.chain_id}

🪙 Token: <b>$${pair.baseToken?.symbol || "UNKNOWN"}</b>

📍 Address:
<code>${signal.token_address}</code>

💰 Initial MCAP: $${formatNumber(update.initial_market_cap)}

📊 Current MCAP: $${formatNumber(update.current_market_cap)}

📈 Change: <b>${
            update.change_percent >= 0 ? "+" : ""
          }${update.change_percent.toFixed(2)}%</b>

🔗 <a href="https://gmgn.ai/${getGmgnChain(signal.chain_id)}/token/${
            signal.token_address
          }">GMGN</a>
🔗 <a href="${getDexScreenerUrl(
            signal.chain_id,
            pair,
            signal.token_address
          )}">DEXSCREENER</a>
`;

          try {
            if (signal.telegram_message_id) {
              // Mevcut Telegram grup/chat
              await sendTelegramMessage(telegramMessage, {
                replyToMessageId: signal.telegram_message_id,
              });
            } else {
              // Eski sinyallerde grup/chat mesaj kimliği bulunmayabilir.
              await sendTelegramMessage(telegramMessage);
            }

            if (signal.telegram_channel_message_id) {
              await sendTelegramMessage(telegramMessage, {
                chatId: process.env.TELEGRAM_SIGNAL_CHAT_ID,
                replyToMessageId: signal.telegram_channel_message_id,
              });
            } else {
              // Yeni alan eklenmeden önce gönderilmiş sinyaller için fallback.
              await sendTelegramMessage(telegramMessage, {
                chatId: process.env.TELEGRAM_SIGNAL_CHAT_ID,
              });
            }

            console.log(
              `📱 ${signal.token_address} → ${update.update_type} Telegram gönderildi.`
            );
          } catch (error) {
            console.log(
              `❌ ${signal.token_address} Telegram update hatası:`,
              error.message
            );
          }
        }
      } catch (error) {
        console.log(`⚠️ Update kontrolü başarısız: ${signal.token_address}`);

        console.log("Chain:", signal.chain_id);
        console.log("Token:", signal.token_address);
        console.log("Error:", error);
        console.log("Stack:", error.stack);
      }
    }

    // ========================================================
    // SCAN FINISHED
    // ========================================================

    const scanFinishedAt = new Date();

    console.log(`\n🏁 WHIZPER SCAN FINISHED: ${formatTime(scanFinishedAt)}`);

    console.log(
      "⏱️ Total scan duration:",
      formatDuration(
        (scanFinishedAt.getTime() - scanStartedAt.getTime()) / 60000
      )
    );
  } catch (error) {
    console.error("❌ WHIZPER MAIN HATA:", error.message);
  } finally {
    profileScanRunning = false;
  }
}

// ============================================================
// SCANNER
// ============================================================

const CHECK_INTERVAL = 30 * 1000;
const OUTCOME_PROCESS_INTERVAL = 60 * 1000;
const TRADE_LOG_CLEANUP_INTERVAL = 6 * 60 * 60 * 1000;
const LEADERBOARD_UPDATE_INTERVAL = 60 * 60 * 1000;
const SOLANA_SNAPSHOT_INTERVAL = 60 * 1000;

async function runOutcomeProcessing() {
  if (outcomeProcessing) {
    return;
  }

  outcomeProcessing = true;

  try {
    await processOutcomes();
  } finally {
    outcomeProcessing = false;
  }
}

async function runTradeLogCleanup() {
  try {
    await deleteExpiredTradeLogs();
    console.log("🧹 2 günden eski işlem logları temizlendi.");
  } catch (error) {
    console.log("⚠️ İşlem logu temizlenemedi:", error.message);
  }
}

async function runLeaderboardUpdate() {
  if (leaderboardProcessing) {
    return;
  }

  leaderboardProcessing = true;

  try {
    const result = await publishLeaderboard("24h");
    console.log(
      `🏆 Leaderboard kanala gönderildi (${result.period}).`
    );
  } catch (error) {
    console.log("⚠️ Leaderboard güncellenemedi:", error.message);
  } finally {
    leaderboardProcessing = false;
  }
}

async function runAdaptiveAnalyzerCardUpdate() {
  if (adaptiveAnalyzerCardProcessing) {
    return;
  }

  adaptiveAnalyzerCardProcessing = true;

  try {
    const result = await publishAdaptiveAnalyzerCard();
    console.log(
      `🧠 Adaptive Analyzer kartı ${result.created ? "oluşturuldu" : "güncellendi"}.`
    );
  } catch (error) {
    console.log("⚠️ Adaptive Analyzer kartı güncellenemedi:", error.message);
  } finally {
    adaptiveAnalyzerCardProcessing = false;
  }
}

async function runAdaptiveScoreBackfill() {
  if (adaptiveScoreBackfillRunning) {
    return;
  }

  adaptiveScoreBackfillRunning = true;

  try {
    const result = await backfillAdaptiveScores();
    console.log(
      `🧠 Adaptive score geçmiş taraması: ${result.saved}/${result.total} kayıt güncellendi, ${result.skipped} kayıt atlandı.`
    );
  } catch (error) {
    console.log("⚠️ Adaptive score geçmiş taraması yapılamadı:", error.message);
  } finally {
    adaptiveScoreBackfillRunning = false;
  }
}

async function runSolanaSignalSnapshots() {
  if (solanaSnapshotProcessing) return;
  solanaSnapshotProcessing = true;

  try {
    const result = await processSolanaSignalSnapshots();
    if (result.processed > 0) {
      console.log(`🟣 Solana snapshot kayıtları: ${result.processed}`);
    }
  } catch (error) {
    console.log("⚠️ Solana snapshot işlemi başarısız:", error.message);
  } finally {
    solanaSnapshotProcessing = false;
  }
}

async function runProfileCandidateTracking() {
  if (profileCandidateProcessing) return;
  profileCandidateProcessing = true;

  try {
    const result = await processProfileCandidates();
    if (result.outcomes > 0) {
      console.log(
        `🧪 Kontrol grubu: ${result.tracked} aday takip edildi, ${result.outcomes} outcome kaydedildi.`
      );
    }
  } catch (error) {
    console.log("⚠️ Kontrol grubu takibi başarısız:", error.message);
  }

  // Bonded sonrası profil sinyalleri: yalnızca ölçüm, Telegram/paper trade yok.
  try {
    const scan = await scanBondedProfiles();
    if (scan.rows.length > 0) {
      console.log(
        `🎓 Bonded izleme: ${scan.watched} token izlendi, ${scan.passed} sinyal, ${scan.failed} elendi.`
      );
    }

    await processBondedProfileSignals();
  } catch (error) {
    console.log("⚠️ Bonded profil takibi başarısız:", error.message);
  } finally {
    profileCandidateProcessing = false;
  }
}

async function startBot() {
  console.log("🚀 WHIZPER BOT STARTED");

  await testSolanaWallet();

  void runTradeLogCleanup();

  setInterval(() => {
    void runTradeLogCleanup();
  }, TRADE_LOG_CLEANUP_INTERVAL);

  void runOutcomeProcessing();

  setInterval(() => {
    void runOutcomeProcessing();
  }, OUTCOME_PROCESS_INTERVAL);

  void runProfileCandidateTracking();

  setInterval(() => {
    void runProfileCandidateTracking();
  }, OUTCOME_PROCESS_INTERVAL);

  // Leaderboard bot açıldığında ve ardından her saatte kanala yeni mesaj olarak gönderilir.
  void runLeaderboardUpdate();
  void runAdaptiveAnalyzerCardUpdate();
  // Eski kayıtlar güncel modelle sonradan puanlanmaz; dashboard kalibrasyonu
  // yalnızca gerçek sinyal anında üretilen adaptive-v2 skorlarını kullanır.
  void runSolanaSignalSnapshots();
  setInterval(() => {
    void runLeaderboardUpdate();
  }, LEADERBOARD_UPDATE_INTERVAL);
  setInterval(() => {
    void runAdaptiveAnalyzerCardUpdate();
  }, LEADERBOARD_UPDATE_INTERVAL);
  setInterval(() => {
    void runSolanaSignalSnapshots();
  }, SOLANA_SNAPSHOT_INTERVAL);

  // 24H / 7D / 14D / 30D inline butonları aynı kartı düzenler.
  void startLeaderboardCallbackPolling();

  while (true) {
    const scanStarted = Date.now();

    await main();

    const scanDuration = Date.now() - scanStarted;

    const waitTime = Math.max(0, CHECK_INTERVAL - scanDuration);

    console.log(`⏳ Next scan in ${Math.ceil(waitTime / 1000)} seconds`);

    await sleep(waitTime);
  }
}

// ============================================================
// START
// ============================================================

startBot();
