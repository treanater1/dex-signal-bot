const { getTokenPairs, selectBestPair } = require("../api/dexscreener");

const {
  executeRealSell,
  getTokenInfo: getRobinhoodTokenInfo,
} = require("./realSelling");

const {
  executeSolanaSell,
  getTokenInfo: getSolanaTokenInfo,
} = require("./solana/solanaSell");

const { supabase } = require("./supabase");

const { sendTelegramMessage, formatTelegramErrorDetail } = require("./telegram");

// ==========================================
// CONFIG
// ==========================================

const TAKE_PROFIT_50 = 50;
const TAKE_PROFIT_2X = 100;
const TAKE_PROFIT_3X = 200;
const DEFAULT_STOP_LOSS = -30;
const SOLANA_STOP_LOSS = -65;

function getStopLossForChain(chainId) {
  return chainId === "solana" ? SOLANA_STOP_LOSS : DEFAULT_STOP_LOSS;
}

// ==========================================
// GET OPEN REAL POSITIONS
// ==========================================

async function getOpenRealPositions() {
  const { data, error } = await supabase
    .from("real_positions")
    .select("*")
    .eq("status", "OPEN");

  if (error) {
    throw new Error(`Open real positions error: ${error.message}`);
  }

  return data || [];
}

// ==========================================
// UPDATE POSITION
// ==========================================

async function updatePosition(positionId, updates) {
  const { data, error } = await supabase
    .from("real_positions")
    .update(updates)
    .eq("id", positionId)
    .select()
    .single();

  if (error) {
    throw new Error(`Real position update error: ${error.message}`);
  }

  return data;
}

// ==========================================
// CHAIN SELL ROUTER
// ==========================================

async function executeChainSell({
  chainId,
  tokenAddress,
  tokenSymbol,
  sellPercent,
  reason,
}) {
  if (chainId === "solana") {
    return await executeSolanaSell({
      chainId,
      tokenAddress,
      tokenSymbol,
      sellPercent,
      reason,
    });
  }

  if (chainId === "robinhood") {
    return await executeRealSell({
      chainId,
      tokenAddress,
      tokenSymbol,
      sellPercent,
      reason,
    });
  }

  throw new Error(`Desteklenmeyen SELL chain: ${chainId}`);
}

async function markStopLossPending(position, currentChangePercent, detail) {
  const isAlreadyPending = position.exit_reason === "STOP_LOSS_PENDING";

  if (!isAlreadyPending) {
    try {
      await updatePosition(position.id, {
        exit_reason: "STOP_LOSS_PENDING",
      });
    } catch (error) {
      console.log("⚠️ Stop loss pending durumu kaydedilemedi:", error.message);
    }

    try {
      await sendTelegramMessage(`
⚠️ <b>WHIZPER STOP LOSS PENDING</b>

🪙 Token: <b>$${position.token_symbol || "UNKNOWN"}</b>

📉 Change: <b>${currentChangePercent.toFixed(2)}%</b>

The sell was triggered but has not completed yet. The position remains open and the bot will retry.

Details: <code>${formatTelegramErrorDetail(detail)}</code>
      `);
    } catch (error) {
      console.log("⚠️ Stop loss pending Telegram hatası:", error.message);
    }
  }
}

// ==========================================
// CHECK ONE POSITION
// ==========================================

async function checkRealPosition(position) {
  const pairs = await getTokenPairs(position.chain_id, position.token_address);

  if (!pairs || pairs.length === 0) {
    console.log(
      `⚠️ Real position market verisi bulunamadı: ${position.token_address}`
    );

    return null;
  }

  const pair = selectBestPair(
    pairs,
    position.chain_id,
    position.token_address,
  );

  if (!pair) {
    return null;
  }

  const currentMarketCap = Number(pair.marketCap);

  const entryMarketCap = Number(position.entry_market_cap);

  if (!Number.isFinite(currentMarketCap) || currentMarketCap <= 0) {
    console.log(`⚠️ Geçersiz current MCAP: ${position.token_address}`);

    return null;
  }

  if (!Number.isFinite(entryMarketCap) || entryMarketCap <= 0) {
    console.log(`⚠️ Geçersiz entry MCAP: ${position.token_address}`);

    return null;
  }

  // ========================================
  // CURRENT CHANGE
  // ========================================

  const currentChangePercent =
    ((currentMarketCap - entryMarketCap) / entryMarketCap) * 100;

  const previousMaxMarketCap =
    Number(position.max_market_cap) || entryMarketCap;

  const maxMarketCap = Math.max(previousMaxMarketCap, currentMarketCap);

  const maxChangePercent =
    ((maxMarketCap - entryMarketCap) / entryMarketCap) * 100;

  const entryUsd = Number(position.entry_usd_amount) || 0;
  const realizedSellUsd = Number(position.realized_sell_usd) || 0;

  const remainingRatio = position.take_profit_2x ? 0 : 1;

  const currentPositionValue = entryUsd * (currentMarketCap / entryMarketCap);

  const remainingValue = currentPositionValue * remainingRatio;

  const totalCurrentValue = realizedSellUsd + remainingValue;

  const pnlUsd = totalCurrentValue - entryUsd;

  const pnlPercent = entryUsd > 0 ? (pnlUsd / entryUsd) * 100 : 0;

  await updatePosition(position.id, {
    current_market_cap: currentMarketCap,
    current_change_percent: currentChangePercent,
    max_market_cap: maxMarketCap,
    max_change_percent: maxChangePercent,
    pnl_usd: pnlUsd,
    pnl_percent: pnlPercent,
  });

  console.log("");
  console.log("================================");

  console.log("📊 REAL POSITION CHECK");

  console.log("================================");

  console.log("Token:", position.token_symbol || "UNKNOWN");

  console.log("Entry MCAP:", entryMarketCap);

  console.log("Current MCAP:", currentMarketCap);

  console.log(
    "Change:",
    `${currentChangePercent >= 0 ? "+" : ""}${currentChangePercent.toFixed(2)}%`
  );

  // ========================================
  // 50% TELEGRAM MILESTONE
  // ========================================

  if (currentChangePercent >= TAKE_PROFIT_50 && !position.take_profit_50) {
    await updatePosition(position.id, {
      take_profit_50: true,
    });

    console.log(
      `🚀 REAL POSITION +50% → ${position.token_symbol || "UNKNOWN"}`
    );

    try {
      await sendTelegramMessage(`
🚀 <b>WHIZPER REAL +50%</b>

🪙 Token: <b>$${position.token_symbol || "UNKNOWN"}</b>

📊 Entry MCAP: $${entryMarketCap.toLocaleString()}
📈 Current MCAP: $${currentMarketCap.toLocaleString()}

📈 Change: <b>+${currentChangePercent.toFixed(2)}%</b>

💡 Monitoring the 2x target.
      `);
    } catch (error) {
      console.log("⚠️ +50% Telegram hatası:", error.message);
    }

    position.take_profit_50 = true;
  }

  // ========================================
  // 2X → SELL ALL TOKENS
  // ========================================

  if (currentChangePercent >= TAKE_PROFIT_2X && !position.take_profit_2x) {
    console.log("");
    console.log("🔥 2X TETİKLENDİ → TÜM TOKENLAR SELL");

    try {
      const sellResult = await executeChainSell({
        chainId: position.chain_id,

        tokenAddress: position.token_address,

        tokenSymbol: position.token_symbol,

        sellPercent: 100,

        reason: "TAKE_PROFIT_2X",
      });

      if (sellResult?.success) {
        const remainingTokenInfo =
          position.chain_id === "solana"
            ? await getSolanaTokenInfo(position.token_address)
            : await getRobinhoodTokenInfo(position.token_address);

        const remainingTokenAmount = remainingTokenInfo.balance.toString();

        const sellUsd = Number(sellResult.expectedUsd) || 0;
        const currentRealizedSellUsd = Number(position.realized_sell_usd) || 0;

        const newRealizedSellUsd = currentRealizedSellUsd + sellUsd;

        await updatePosition(position.id, {
          take_profit_2x: true,

          tp_2x_sell_percent: 100,

          tp_2x_sell_amount: sellResult.sellAmount,

          tp_2x_tx_hash: sellResult.transactionHash,

          remaining_token_amount: remainingTokenAmount,
          realized_sell_usd: newRealizedSellUsd,

          exit_reason: "TAKE_PROFIT_2X",

          status: "CLOSED",

          closed_at: new Date().toISOString(),
        });

        console.log("✅ 2X → tüm tokenlar satıldı. Pozisyon kapatıldı.");

        try {
          await sendTelegramMessage(`
🔥 <b>WHIZPER REAL 2X</b>

🪙 Token: <b>$${position.token_symbol || "UNKNOWN"}</b>

📈 Change: <b>+${currentChangePercent.toFixed(2)}%</b>

💰 <b>ALL TOKENS SOLD — POSITION CLOSED</b>

🔗 TX: <a href="https://robinscan.io/tx/${sellResult.transactionHash}">${
            sellResult.transactionHash
          }</a>
          `);
        } catch (error) {
          console.log("⚠️ 2X Telegram hatası:", error.message);
        }
      } else {
        console.log("🟡 2X SELL dry-run.");
      }
    } catch (error) {
      console.log(`❌ 2X SELL başarısız: ${error.message}`);
    }
  }

  // ========================================
  // 3X → SELL REMAINING 100%
  // ========================================

  // Otomatik 3X tam satış kullanıcı isteğiyle devre dışı.
  // Blok silinmedi; ileride yeniden etkinleştirmek için yorumdan çıkarılabilir.
  /*
  if (currentChangePercent >= TAKE_PROFIT_3X && !position.take_profit_3x) {
    console.log("");
    console.log("🚀 3X TETİKLENDİ → KALAN %100 SELL");

    try {
      const sellResult = await executeChainSell({
        chainId: position.chain_id,
        tokenAddress: position.token_address,
        tokenSymbol: position.token_symbol,
        sellPercent: 100,
        reason: "TAKE_PROFIT_3X",
      });

      if (sellResult?.success) {
        const remainingTokenInfo =
          position.chain_id === "solana"
            ? await getSolanaTokenInfo(position.token_address)
            : await getRobinhoodTokenInfo(position.token_address);

        const remainingTokenAmount = remainingTokenInfo.balance.toString();

        const sellUsd = Number(sellResult.expectedUsd) || 0;

        const currentRealizedSellUsd = Number(position.realized_sell_usd) || 0;

        const newRealizedSellUsd = currentRealizedSellUsd + sellUsd;

        await updatePosition(position.id, {
          take_profit_3x: true,

          tp_3x_sell_percent: 100,

          tp_3x_sell_amount: sellResult.sellAmount,

          tp_3x_tx_hash: sellResult.transactionHash,

          remaining_token_amount: remainingTokenAmount,

          realized_sell_usd: newRealizedSellUsd,

          exit_reason: "TAKE_PROFIT_3X",

          status: "CLOSED",

          closed_at: new Date().toISOString(),
        });

        console.log("✅ 3X → kalan %100 SELL tamamlandı. Pozisyon kapatıldı.");

        try {
          await sendTelegramMessage(`
🚀 <b>WHIZPER REAL 3X</b>

🪙 Token: <b>$${position.token_symbol || "UNKNOWN"}</b>

📈 Change: <b>+${currentChangePercent.toFixed(2)}%</b>

💰 <b>ALL REMAINING TOKENS SOLD</b>

🔗 TX: <code>${sellResult.transactionHash}</code>
        `);
        } catch (error) {
          console.log("⚠️ 3X Telegram hatası:", error.message);
        }
      } else {
        console.log("🟡 3X SELL dry-run.");
      }
    } catch (error) {
      console.log(`❌ 3X SELL başarısız: ${error.message}`);
    }
  }
  */

  // ========================================
  // STOP LOSS → SELL REMAINING 100%
  // ========================================

  const stopLossThreshold = getStopLossForChain(position.chain_id);

  if (currentChangePercent <= stopLossThreshold && !position.stop_loss) {
    console.log("");
    console.log(
      `🛑 STOP LOSS (${stopLossThreshold}%) TETİKLENDİ → KALAN TOKENLAR SELL`
    );

    try {
      const sellResult = await executeChainSell({
        chainId: position.chain_id,

        tokenAddress: position.token_address,

        tokenSymbol: position.token_symbol,

        sellPercent: 100,

        reason: "STOP_LOSS",
      });

      if (sellResult?.success) {
        await updatePosition(position.id, {
          stop_loss: true,

          final_sell_amount: sellResult.sellAmount,

          final_sell_tx_hash: sellResult.transactionHash,

          exit_reason: "STOP_LOSS",

          status: "CLOSED",

          closed_at: new Date().toISOString(),
        });

        console.log("🛑 STOP LOSS → pozisyon kapatıldı.");

        try {
          await sendTelegramMessage(`
🛑 <b>WHIZPER REAL STOP LOSS</b>

🪙 Token: <b>$${position.token_symbol || "UNKNOWN"}</b>

📉 Change: <b>${currentChangePercent.toFixed(2)}%</b>

💰 All remaining tokens were sold.

🔗 TX: <code>${sellResult.transactionHash}</code>
          `);
        } catch (error) {
          console.log("⚠️ Stop loss Telegram hatası:", error.message);
        }
      } else {
        console.log("🟡 Stop loss SELL dry-run.");

        await markStopLossPending(
          position,
          currentChangePercent,
          "The sell remained in dry-run mode."
        );
      }
    } catch (error) {
      console.log(`❌ Stop loss SELL başarısız: ${error.message}`);

      await markStopLossPending(position, currentChangePercent, error.message);
    }
  }

  return {
    positionId: position.id,

    tokenAddress: position.token_address,

    currentMarketCap,

    currentChangePercent,
  };
}

async function sellAllOpenPositions() {
  const positions = await getOpenRealPositions();

  console.log("");
  console.log("================================");
  console.log("🚨 OPEN POZİSYONLAR SATILIYOR");
  console.log("================================");
  console.log("Açık pozisyon:", positions.length);

  if (positions.length === 0) {
    console.log("ℹ️ Satılacak OPEN pozisyon yok.");
    return;
  }

  for (const position of positions) {
    console.log("");
    console.log("--------------------------------");
    console.log("SELL:", position.token_symbol);
    console.log("Chain:", position.chain_id);
    console.log("Token:", position.token_address);

    try {
      const sellResult = await executeChainSell({
        chainId: position.chain_id,
        tokenAddress: position.token_address,
        tokenSymbol: position.token_symbol,
        sellPercent: 100,
        reason: "MANUAL_CLOSE",
      });

      if (!sellResult?.success) {
        console.log(`❌ SELL başarısız: ${position.token_symbol}`);
        continue;
      }

      await updatePosition(position.id, {
        final_sell_amount: sellResult.sellAmount,
        final_sell_tx_hash: sellResult.transactionHash,
        exit_reason: "MANUAL_CLOSE",
        status: "CLOSED",
        closed_at: new Date().toISOString(),
      });

      console.log(`✅ ${position.token_symbol} tamamen satıldı.`);

      console.log("TX:", sellResult.transactionHash);
    } catch (error) {
      console.error(`❌ ${position.token_symbol} SELL ERROR:`, error.message);
    }
  }

  console.log("");
  console.log("================================");
  console.log("✅ OPEN POZİSYON SELL İŞLEMİ BİTTİ");
  console.log("================================");
}

// ==========================================
// PROCESS ALL OPEN POSITIONS
// ==========================================

async function processRealPositions() {
  const positions = await getOpenRealPositions();

  console.log(`💰 Açık real position sayısı: ${positions.length}`);

  for (const position of positions) {
    try {
      await checkRealPosition(position);
    } catch (error) {
      console.log(
        `⚠️ Real position kontrolü başarısız: ${position.token_address}`,
        error.message
      );
    }
  }
}

// ==========================================
// EXPORTS
// ==========================================

module.exports = {
  getOpenRealPositions,
  checkRealPosition,
  processRealPositions,
  sellAllOpenPositions,
};
