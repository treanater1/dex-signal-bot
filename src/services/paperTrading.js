const { supabase } = require("./supabase");
const { getTokenPairsBatch, selectBestPair } = require("../api/dexscreener");
const { startShadowEvaluation } = require("./shadowStrategies");

const PAPER_TRADE_ENABLED =
  String(process.env.PAPER_TRADE_ENABLED ?? "true").toLowerCase() === "true";
const PAPER_TRADE_AMOUNT_USD = Number(process.env.PAPER_TRADE_AMOUNT_USD || 5);
const PAPER_TRADE_MIN_WHIZPER_SCORE = Number(
  process.env.PAPER_TRADE_MIN_WHIZPER_SCORE || 45,
);
const TAKE_PROFIT_PERCENT = 100;
const configuredStopLoss = Number(process.env.PAPER_STOP_LOSS_PERCENT || -50);
const PAPER_STOP_LOSS_PERCENT =
  Number.isFinite(configuredStopLoss) && configuredStopLoss < 0
    ? configuredStopLoss
    : -50;
const LADDER_PROFIT_PROTECTION_PERCENT = Math.max(
  0,
  Number(process.env.PAPER_LADDER_PROFIT_PROTECTION_PERCENT || 10),
);
const NEAR_TARGET_PERCENT = Number(process.env.PAPER_NEAR_TARGET_PERCENT || 85);
const NEAR_TARGET_EXIT_PERCENT = Number(process.env.PAPER_NEAR_TARGET_EXIT_PERCENT || 50);
const BATCH_SIZE = 30;
const MIN_SELLABLE_LIQUIDITY_USD = Math.max(
  0,
  Number(process.env.PAPER_MIN_SELLABLE_LIQUIDITY_USD || 5_000),
);
const MAX_INACTIVE_MINUTES = Math.max(
  1,
  Number(process.env.PAPER_MAX_INACTIVE_MINUTES || 120),
);
const MIN_ACTIVITY_TRADES_5M = Math.max(
  0,
  Number(process.env.PAPER_MIN_ACTIVITY_TRADES_5M || 3),
);
const MIN_MARKET_MOVE_PERCENT = Math.max(
  0,
  Number(process.env.PAPER_MIN_MARKET_MOVE_PERCENT || 2),
);
const EXIT_STRATEGY_BASELINE_A = "BASELINE_A";
const EXIT_STRATEGY_LADDER_B = "LADDER_B";
const PAPER_PROFILE_NAME = "SOLANA_2X_PLUS_BALANCED_V2";
const MISSING_PAIR_CLOSE_AFTER_CHECKS = 3;
const missingPairChecks = new Map();

function checkPaperTradeProfile({
  chainId,
  pairAgeMinutes,
  paymentToDetectionMinutes,
  marketCap,
  liquidity,
  volume5m,
  volume1h,
  buys5m,
  sells5m,
  whizperScore,
}) {
  const reasons = [];
  const chain = String(chainId || "").toLowerCase();
  const buySellRatio = Number(sells5m) > 0
    ? Number(buys5m) / Number(sells5m)
    : NaN;
  const isBetween = (value, minimum, maximum) =>
    value !== null && value !== undefined && value !== "" &&
    Number.isFinite(Number(value)) && Number(value) >= minimum && Number(value) <= maximum;

  // İlk 24 saatte 2x+ gözlemlenen Solana sinyallerinin sinyal-anı
  // dağılımından seçilen kontrollü paper trade deney profili.
  const limits = chain === "solana"
    ? {
        marketCap: [65_000, 150_000],
        liquidity: [22_000, 40_000],
        volume5m: [20_000, 90_000],
        volume1h: [80_000, 250_000],
        pairAge: [5, 25],
        paymentDetection: [0, 8],
        whizperScore: 45,
      }
    : null;

  if (!limits) {
    reasons.push("unsupported_chain");
    return { passed: false, reasons, profile: PAPER_PROFILE_NAME };
  }
  if (!isBetween(marketCap, ...limits.marketCap)) {
    reasons.push("market_cap");
  }
  if (!isBetween(liquidity, ...limits.liquidity)) {
    reasons.push("liquidity");
  }
  if (!isBetween(volume5m, ...limits.volume5m)) {
    reasons.push("volume_5m");
  }
  if (!isBetween(volume1h, ...limits.volume1h)) {
    reasons.push("volume_1h");
  }
  if (!isBetween(pairAgeMinutes, ...limits.pairAge)) {
    reasons.push("pair_age");
  }
  if (!isBetween(paymentToDetectionMinutes, ...limits.paymentDetection)) {
    reasons.push("payment_to_detection");
  }
  if (!isBetween(buySellRatio, 1, 2.5)) {
    reasons.push("buy_sell_ratio_5m");
  }
  if (!Number.isFinite(Number(whizperScore)) || Number(whizperScore) < limits.whizperScore) {
    reasons.push("whizper_score");
  }

  return { passed: reasons.length === 0, reasons, profile: PAPER_PROFILE_NAME };
}

async function openPaperPosition({
  signalId,
  chainId,
  tokenAddress,
  tokenSymbol,
  entryMarketCap,
  whizperScore,
  liquidity,
  volume5m,
  volume1h,
  buys5m,
  sells5m,
  pairAgeAtPaymentMinutes,
  paymentToDetectionMinutes,
}) {
  if (!PAPER_TRADE_ENABLED) return { skipped: true, reason: "DISABLED" };
  if (String(chainId || "").toLowerCase() !== "solana") {
    return { skipped: true, reason: "UNSUPPORTED_CHAIN" };
  }

  const normalizedScore = Number(whizperScore);
  if (
    !Number.isFinite(normalizedScore) ||
    normalizedScore < PAPER_TRADE_MIN_WHIZPER_SCORE
  ) {
    console.log(
      `⏭️ PAPER BUY ATLANDI → $${tokenSymbol || "UNKNOWN"} | Whizper Score: ${Number.isFinite(normalizedScore) ? normalizedScore : "N/A"} (minimum: ${PAPER_TRADE_MIN_WHIZPER_SCORE})`,
    );
    return { skipped: true, reason: "WHIZPER_SCORE_OUT_OF_RANGE" };
  }

  const profileResult = checkPaperTradeProfile({
    chainId,
    pairAgeMinutes: pairAgeAtPaymentMinutes,
    paymentToDetectionMinutes,
    marketCap: entryMarketCap,
    liquidity,
    volume5m,
    volume1h,
    buys5m,
    sells5m,
    whizperScore: normalizedScore,
  });
  if (!profileResult.passed) {
    console.log(
      `⏭️ PAPER BUY ATLANDI → $${tokenSymbol || "UNKNOWN"} | ${profileResult.profile}: ${profileResult.reasons.join(", ")}`,
    );
    return { skipped: true, reason: "TARGET_PROFILE_OUT_OF_RANGE", details: profileResult.reasons };
  }

  const { data, error } = await supabase
    .from("paper_positions")
    .upsert(
      {
        signal_id: signalId,
        chain_id: chainId,
        token_address: tokenAddress,
        token_symbol: tokenSymbol || null,
        entry_market_cap: entryMarketCap,
        entry_usd_amount: PAPER_TRADE_AMOUNT_USD,
        // Solana 2x+ deneyi: 2x'te tamamı satılır, 2x'e yaklaşıp dönerse +50%'de
        // tamamı satılır, -50% zorunlu stop uygulanır.
        // Eski kademeli pozisyonlar varsa kendi exit_strategy değerleriyle korunur.
        exit_strategy: EXIT_STRATEGY_BASELINE_A,
        current_market_cap: entryMarketCap,
        max_market_cap: entryMarketCap,
      },
      { onConflict: "signal_id", ignoreDuplicates: true },
    )
    .select()
    .maybeSingle();

  if (error) {
    throw new Error(`Paper position create error: ${error.message}`);
  }

  if (!data) return { skipped: true, reason: "EXISTING_POSITION" };

  try {
    await startShadowEvaluation(data);
  } catch (shadowError) {
    // Karşılaştırma kaydı başarısız olsa da gerçek baseline A paper pozisyonu açık kalır.
    console.log("⚠️ Shadow strategy kaydı açılamadı:", shadowError.message);
  }

  console.log(
    `📄 PAPER BUY → $${tokenSymbol || "UNKNOWN"} | $${PAPER_TRADE_AMOUNT_USD} | ${PAPER_PROFILE_NAME} | Whizper Score: ${normalizedScore}`,
  );
  return { success: true, position: data };
}

async function getOpenPaperPositions() {
  const { data, error } = await supabase
    .from("paper_positions")
    .select("*")
    .eq("status", "OPEN");

  if (error) {
    throw new Error(`Open paper positions error: ${error.message}`);
  }

  return data || [];
}

function getPaperPositionValue(position, currentMarketCap) {
  const entryUsd = Number(position.entry_usd_amount) || PAPER_TRADE_AMOUNT_USD;
  const entryMarketCap = Number(position.entry_market_cap);
  const remainingPercent = Math.max(0, Math.min(100, Number(position.remaining_percent ?? 100)));
  return entryUsd * (currentMarketCap / entryMarketCap) * (remainingPercent / 100);
}

async function sellPaperPosition({
  position,
  currentMarketCap,
  changePercent,
  sellPercentOfRemaining,
  exitReason,
  positionUpdates = {},
}) {
  const entryUsd = Number(position.entry_usd_amount) || PAPER_TRADE_AMOUNT_USD;
  const remainingPercent = Math.max(0, Math.min(100, Number(position.remaining_percent ?? 100)));
  const sellPercent = Math.max(0, Math.min(100, sellPercentOfRemaining));
  const saleUsd = getPaperPositionValue(position, currentMarketCap) * (sellPercent / 100);
  const remainingAfterPercent = remainingPercent * (1 - sellPercent / 100);
  const realizedSellUsd = (Number(position.realized_sell_usd) || 0) + saleUsd;
  const isClosed = remainingAfterPercent < 0.0001;
  const remainingValueUsd = isClosed
    ? 0
    : entryUsd * (currentMarketCap / Number(position.entry_market_cap)) * (remainingAfterPercent / 100);
  const totalPnlUsd = realizedSellUsd + remainingValueUsd - entryUsd;
  const updates = {
    current_market_cap: currentMarketCap,
    current_change_percent: changePercent,
    max_market_cap: Math.max(Number(position.max_market_cap) || 0, currentMarketCap),
    max_change_percent: Math.max(Number(position.max_change_percent) || 0, changePercent),
    remaining_percent: isClosed ? 0 : remainingAfterPercent,
    realized_sell_usd: realizedSellUsd,
    pnl_usd: totalPnlUsd,
    pnl_percent: (totalPnlUsd / entryUsd) * 100,
    last_market_activity_at: new Date().toISOString(),
    ...positionUpdates,
    ...(isClosed
      ? {
          exit_market_cap: currentMarketCap,
          exit_change_percent: changePercent,
          exit_usd_amount: realizedSellUsd,
          status: "CLOSED",
          exit_reason: exitReason,
          closed_at: new Date().toISOString(),
        }
      : {}),
  };
  const { error } = await supabase
    .from("paper_positions")
    .update(updates)
    .eq("id", position.id);

  if (error) {
    throw new Error(`Paper position close error: ${error.message}`);
  }

  const actionLabel = {
    TAKE_PROFIT_2X: "PAPER 2X",
    LADDER_2X_SELL_50: "PAPER B 2X %50",
    LADDER_3X_SELL_25: "PAPER B 3X %25",
    LADDER_4X_SELL_REMAINING: "PAPER B 4X KALAN",
    LADDER_PROFIT_PROTECTION_10: "PAPER B KÂR KORUMA",
    NEAR_2X_PULLBACK_50: "PAPER 2X'E YAKLAŞIP DÖNDÜ",
    PAPER_STOP_LOSS_50: "PAPER STOP LOSS %50",
  }[exitReason] || "PAPER SELL";
  console.log(
    `📄 ${actionLabel} → $${position.token_symbol || "UNKNOWN"} | ${changePercent >= 0 ? "+" : ""}${changePercent.toFixed(2)}%`,
  );
  return { ...position, ...updates };
}

function marketActivityAt(position, pair, currentMarketCap) {
  const previousMarketCap = Number(position.current_market_cap);
  const marketMovePercent = previousMarketCap > 0
    ? Math.abs(((currentMarketCap - previousMarketCap) / previousMarketCap) * 100)
    : 0;
  const fiveMinuteTrades = Number(pair?.txns?.m5?.buys || 0) + Number(pair?.txns?.m5?.sells || 0);
  const active = marketMovePercent >= MIN_MARKET_MOVE_PERCENT
    || fiveMinuteTrades >= MIN_ACTIVITY_TRADES_5M;
  return active
    ? new Date().toISOString()
    : position.last_market_activity_at || position.opened_at || new Date().toISOString();
}

function inactiveTooLong(lastActivityAt) {
  const timestamp = new Date(lastActivityAt).getTime();
  return Number.isFinite(timestamp)
    && Date.now() - timestamp >= MAX_INACTIVE_MINUTES * 60_000;
}

// Pozisyon hedefe yaklaşmış (varsayılan +85%) ama 2x yapmadan kârın +50%'sine
// geri dönmüşse true döner.
function shouldExitNearTargetPullback(maxChangePercent, changePercent) {
  return (Number(maxChangePercent) || 0) >= NEAR_TARGET_PERCENT
    && changePercent <= NEAR_TARGET_EXIT_PERCENT;
}

async function applyLadderB(position, currentMarketCap, changePercent) {
  let workingPosition = position;

  // Her seviye ilk kez görüldüğünde uygulanır. Bot bir taramayı kaçırırsa,
  // kaçan tüm kademeler güncel piyasa değeri üzerinden aynı turda tamamlanır.
  if (changePercent >= 100 && !workingPosition.ladder_sold_2x) {
    workingPosition = await sellPaperPosition({
      position: workingPosition,
      currentMarketCap,
      changePercent,
      sellPercentOfRemaining: 50,
      exitReason: "LADDER_2X_SELL_50",
      positionUpdates: {
        ladder_sold_2x: true,
        initial_capital_recovered: true,
      },
    });
  }

  if (changePercent >= 200 && !workingPosition.ladder_sold_3x) {
    workingPosition = await sellPaperPosition({
      position: workingPosition,
      currentMarketCap,
      changePercent,
      sellPercentOfRemaining: 50,
      exitReason: "LADDER_3X_SELL_25",
      positionUpdates: { ladder_sold_3x: true },
    });
  }

  if (changePercent >= 300 && !workingPosition.ladder_sold_4x) {
    await sellPaperPosition({
      position: workingPosition,
      currentMarketCap,
      changePercent,
      sellPercentOfRemaining: 100,
      exitReason: "LADDER_4X_SELL_REMAINING",
      positionUpdates: { ladder_sold_4x: true },
    });
  }
}

async function updatePaperPosition(position, pair, currentMarketCap) {
  const entryMarketCap = Number(position.entry_market_cap);
  if (!Number.isFinite(entryMarketCap) || entryMarketCap <= 0) return;

  const changePercent = ((currentMarketCap - entryMarketCap) / entryMarketCap) * 100;
  const lastMarketActivityAt = marketActivityAt(position, pair, currentMarketCap);
  const exitStrategy = position.exit_strategy || EXIT_STRATEGY_BASELINE_A;
  if (inactiveTooLong(lastMarketActivityAt)) {
    await sellPaperPosition({
      position,
      currentMarketCap,
      changePercent,
      sellPercentOfRemaining: 100,
      exitReason: "MARKET_STAGNANT",
    });
    console.log(`⏱️ PAPER MARKET STAGNANT → $${position.token_symbol || "UNKNOWN"}`);
    return;
  }
  // 2x kademesi görüldükten sonra token girişin yalnızca %10 üstüne geri
  // çekilirse kalan miktarı koruruz. Bu seviyeye kadar 3x/4x kademeleri
  // normal şekilde çalışmaya devam eder.
  if (
    exitStrategy === EXIT_STRATEGY_LADDER_B
    && position.ladder_sold_2x
    && changePercent <= LADDER_PROFIT_PROTECTION_PERCENT
  ) {
    await sellPaperPosition({
      position,
      currentMarketCap,
      changePercent,
      sellPercentOfRemaining: 100,
      exitReason: "LADDER_PROFIT_PROTECTION_10",
    });
    return;
  }

  // Girişten -50% düşüş, çıkış stratejisinden bağımsız zorunlu stop-loss'tur.
  if (changePercent <= PAPER_STOP_LOSS_PERCENT) {
    await sellPaperPosition({
      position,
      currentMarketCap,
      changePercent,
      sellPercentOfRemaining: 100,
      exitReason: "PAPER_STOP_LOSS_50",
    });
    return;
  }

  if (
    exitStrategy === EXIT_STRATEGY_BASELINE_A
    && shouldExitNearTargetPullback(position.max_change_percent, changePercent)
  ) {
    await sellPaperPosition({
      position,
      currentMarketCap,
      changePercent,
      sellPercentOfRemaining: 100,
      exitReason: "NEAR_2X_PULLBACK_50",
    });
    return;
  }

  if (exitStrategy === EXIT_STRATEGY_LADDER_B) {
    await applyLadderB(position, currentMarketCap, changePercent);
    if (changePercent >= TAKE_PROFIT_PERCENT) return;
  }

  if (exitStrategy === EXIT_STRATEGY_BASELINE_A && changePercent >= TAKE_PROFIT_PERCENT) {
    await sellPaperPosition({
      position,
      currentMarketCap,
      changePercent,
      sellPercentOfRemaining: 100,
      exitReason: "TAKE_PROFIT_2X",
    });
    return;
  }

  const entryUsd = Number(position.entry_usd_amount) || PAPER_TRADE_AMOUNT_USD;
  const realizedSellUsd = Number(position.realized_sell_usd) || 0;
  const remainingValueUsd = getPaperPositionValue(position, currentMarketCap);
  const pnlUsd = realizedSellUsd + remainingValueUsd - entryUsd;
  const { error } = await supabase
    .from("paper_positions")
    .update({
      current_market_cap: currentMarketCap,
      current_change_percent: changePercent,
      max_market_cap: Math.max(Number(position.max_market_cap) || 0, currentMarketCap),
      max_change_percent: Math.max(Number(position.max_change_percent) || 0, changePercent),
      pnl_usd: pnlUsd,
      pnl_percent: (pnlUsd / entryUsd) * 100,
      last_market_activity_at: lastMarketActivityAt,
    })
    .eq("id", position.id);

  if (error) {
    throw new Error(`Paper position update error: ${error.message}`);
  }
}

function hasWithdrawnLiquidity(pair) {
  if (!pair) return false;
  const liquidity = Number(pair.liquidity?.usd);
  return !Number.isFinite(liquidity) || liquidity <= MIN_SELLABLE_LIQUIDITY_USD;
}

async function processPaperPositions() {
  if (!PAPER_TRADE_ENABLED) return;

  const positions = await getOpenPaperPositions();
  if (positions.length === 0) return;

  const positionsByChain = new Map();
  for (const position of positions) {
    if (!positionsByChain.has(position.chain_id)) positionsByChain.set(position.chain_id, []);
    positionsByChain.get(position.chain_id).push(position);
  }

  for (const [chainId, chainPositions] of positionsByChain) {
    const pairMap = new Map();
    const addresses = [...new Set(chainPositions.map((position) => position.token_address))];

    for (let start = 0; start < addresses.length; start += BATCH_SIZE) {
      const batch = addresses.slice(start, start + BATCH_SIZE);
      let pairs = [];
      try {
        pairs = await getTokenPairsBatch(chainId, batch);
      } catch (error) {
        console.log(`⚠️ Paper market verisi alınamadı (${chainId}):`, error.message);
        continue;
      }

      for (const address of batch) {
        const pair = selectBestPair(pairs, chainId, address);
        if (pair) pairMap.set(address, pair);
      }
    }

    for (const position of chainPositions) {
      const pair = pairMap.get(position.token_address);
      if (!pair) {
        const misses = (missingPairChecks.get(position.id) || 0) + 1;
        missingPairChecks.set(position.id, misses);
        if (misses >= MISSING_PAIR_CLOSE_AFTER_CHECKS) {
          await sellPaperPosition({
            position,
            currentMarketCap: 0,
            changePercent: -100,
            sellPercentOfRemaining: 100,
            exitReason: "MARKET_DATA_UNAVAILABLE",
          });
          missingPairChecks.delete(position.id);
          console.log(`🚫 PAPER MARKET DATA UNAVAILABLE → $${position.token_symbol || "UNKNOWN"}`);
        }
        continue;
      }
      missingPairChecks.delete(position.id);
      if (hasWithdrawnLiquidity(pair)) {
        try {
          await sellPaperPosition({
            position,
            currentMarketCap: 0,
            changePercent: -100,
            sellPercentOfRemaining: 100,
            exitReason: "LIQUIDITY_WITHDRAWN",
          });
          console.log(`🚫 PAPER LIQUIDITY WITHDRAWN → $${position.token_symbol || "UNKNOWN"}`);
        } catch (error) {
          console.log(`⚠️ Paper liquidity exit başarısız (${position.token_address}):`, error.message);
        }
        continue;
      }
      const currentMarketCap = Number(pair?.marketCap);
      if (!Number.isFinite(currentMarketCap) || currentMarketCap <= 0) continue;

      try {
        await updatePaperPosition(position, pair, currentMarketCap);
      } catch (error) {
        console.log(`⚠️ Paper position güncellenemedi (${position.token_address}):`, error.message);
      }
    }
  }
}

module.exports = {
  PAPER_TRADE_ENABLED,
  PAPER_PROFILE_NAME,
  checkPaperTradeProfile,
  shouldExitNearTargetPullback,
  openPaperPosition,
  processPaperPositions,
};
