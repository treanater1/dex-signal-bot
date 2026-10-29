const { ethers } = require("ethers");
const { wallet, provider } = require("./wallet");

const { getTokenPairs, selectBestPair } = require("../api/dexscreener");

const { sendTelegramMessage, formatTelegramErrorDetail } = require("./telegram");

const {
  getRobinhoodQuote,
  getRobinhoodSellQuote,
  ROBINHOOD_CHAIN_ID,
} = require("./swap/robinhoodSwap");
const { usdToEth } = require("./ethPrice");

const { supabase } = require("./supabase");

const { executeSolanaBuy } = require("./solana/solanaBuy");

const { logTrade } = require("./tradeLogger");

// ==========================================
// CONFIG
// ==========================================

const REAL_TRADE_ENABLED =
  String(process.env.REAL_TRADE_ENABLED).toLowerCase() === "true";

const REAL_TRADE_AMOUNT_USD = Number(process.env.REAL_TRADE_AMOUNT_USD || 1);

// İlk canlı test için kesin hard cap
const HARD_MAX_TRADE_USD = 3;

const ROBINHOOD_CHAIN_NAME = "robinhood";

// Aynı token için aynı anda iki BUY engellenir.
const activeBuys = new Set();
const recentSafetyWarningTokens = new Map();
const SAFETY_WARNING_DEDUPE_MS = 10 * 60 * 1000;

// ==========================================
// HELPERS
// ==========================================

// ==========================================
// ROBINHOOD BUY SAFETY
// ==========================================

// $3 BUY için en az %85 geri satış quote'u bekliyoruz.
// Örn:
// BUY = $3
// SELL quote >= $2.55 → PASS
// SELL quote <  $2.55 → BLOCK
const MIN_SELL_VALUE_RATIO = 0.85;

async function checkRobinhoodBuySafety({
  tokenAddress,
  tokenSymbol,
  walletAddress,
  tradeAmountUsd,
  buyQuote,
}) {
  console.log("");
  console.log("================================");
  console.log("🛡️ ROBINHOOD BUY SAFETY CHECK");
  console.log("================================");

  // ==========================================
  // BUY AMOUNT
  // ==========================================

  const buyAmount = buyQuote?.buyAmount;

  if (!buyAmount) {
    throw new Error("BUY safety: 0x buyAmount bulunamadı.");
  }

  const buyAmountFormatted = buyQuote.buyAmountFormatted;

  if (!buyAmountFormatted || Number(buyAmountFormatted) <= 0) {
    throw new Error("BUY safety: geçerli token miktarı alınamadı.");
  }

  console.log("BUY token amount:", buyAmountFormatted);

  // ==========================================
  // SELL QUOTE
  // ==========================================

  console.log("");
  console.log("⏳ Reverse SELL quote alınıyor...");

  const sellQuote = await getRobinhoodSellQuote({
    tokenAddress,
    sellAmount: buyAmountFormatted,
    taker: walletAddress,
  });

  if (!sellQuote) {
    throw new Error("BUY safety: SELL quote alınamadı.");
  }

  // ==========================================
  // SELL ISSUES
  // ==========================================

  const issues = sellQuote.issues || {};

  // Ters satış quote'u, satın alma gerçekleşmeden önce istenir.
  // Bu yüzden 0x, henüz cüzdanda olmayan token için balance issue döndürür.
  // Bu beklenen durum alımı engellememeli; geri satış değeri aşağıda kontrol edilir.
  const reverseQuoteHasBalanceIssue = Boolean(issues.balance);

  if (reverseQuoteHasBalanceIssue) {
    console.log("ℹ️ Reverse SELL quote: token henüz cüzdanda değil.");
  }

  // Bakiye yokken simülasyonun tamamlanamaması da beklenir. Bakiye sorunu
  // yoksa bu, gerçek bir quote/simülasyon riski olduğundan işlemi engeller.
  const reverseQuoteSimulationIncomplete = issues.simulationIncomplete === true;

  if (reverseQuoteSimulationIncomplete && !reverseQuoteHasBalanceIssue) {
    throw new Error("BUY safety: SELL simulation tamamlanamadı.");
  }

  if (
    Array.isArray(issues.invalidSourcesPassed) &&
    issues.invalidSourcesPassed.length > 0
  ) {
    throw new Error(
      `BUY safety: SELL invalid sources: ${JSON.stringify(
        issues.invalidSourcesPassed
      )}`
    );
  }

  // ==========================================
  // EXPECTED ETH
  // ==========================================

  const expectedSellEth = Number(sellQuote.ethAmountFormatted);

  if (!Number.isFinite(expectedSellEth) || expectedSellEth <= 0) {
    throw new Error("BUY safety: SELL quote geçerli ETH miktarı döndürmedi.");
  }

  console.log("Expected SELL ETH:", expectedSellEth);

  // ==========================================
  // ETH/USD
  // ==========================================

  const ethConversion = await usdToEth(1);

  const ethUsdPrice = Number(ethConversion.ethUsdPrice);

  if (!Number.isFinite(ethUsdPrice) || ethUsdPrice <= 0) {
    throw new Error("BUY safety: ETH/USD fiyatı alınamadı.");
  }

  // ==========================================
  // EXPECTED SELL USD
  // ==========================================

  const expectedSellUsd = expectedSellEth * ethUsdPrice;

  const minimumSellUsd = tradeAmountUsd * MIN_SELL_VALUE_RATIO;

  const sellLossPercent =
    ((tradeAmountUsd - expectedSellUsd) / tradeAmountUsd) * 100;

  console.log("");
  console.log("========== SELL SAFETY ==========");

  console.log("BUY amount:", `$${tradeAmountUsd.toFixed(2)}`);

  console.log("Expected SELL:", `$${expectedSellUsd.toFixed(4)}`);

  console.log("Minimum SELL:", `$${minimumSellUsd.toFixed(4)}`);

  console.log("Expected loss:", `${sellLossPercent.toFixed(2)}%`);

  console.log(
    "Reverse SELL simulation:",
    reverseQuoteSimulationIncomplete ? "Bakiye oluşmadan tamamlanamadı" : "OK"
  );

  // ==========================================
  // CHECK 1
  // SELL VALUE
  // ==========================================

  if (!Number.isFinite(expectedSellUsd) || expectedSellUsd < minimumSellUsd) {
    return {
      passed: false,

      reason: "SELL_EXPECTED_VALUE_TOO_LOW",

      tradeAmountUsd,

      expectedSellEth,

      expectedSellUsd,

      minimumSellUsd,

      sellLossPercent,

      reverseQuoteHasBalanceIssue,

      reverseQuoteSimulationIncomplete,

      sellQuote,
    };
  }

  // ==========================================
  // PASS
  // ==========================================

  console.log("");
  console.log("✅ ROBINHOOD BUY SAFETY PASSED");

  return {
    passed: true,

    reason: "OK",

    tradeAmountUsd,

    expectedSellEth,

    expectedSellUsd,

    minimumSellUsd,

    sellLossPercent,

    reverseQuoteHasBalanceIssue,

    reverseQuoteSimulationIncomplete,

    sellQuote,
  };
}

function escapeTelegramHtml(value) {
  return String(value ?? "N/A")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function formatUsd(value) {
  return Number.isFinite(Number(value)) ? `$${Number(value).toFixed(4)}` : "N/A";
}

function getTokenSafetyWarning(errorMessage) {
  const message = String(errorMessage || "");

  if (message.includes("SELL likiditesi bulunamadı")) {
    return "Insufficient liquidity for a sell.";
  }

  if (message.includes("SELL simulation tamamlanamadı")) {
    return "The sell simulation could not be completed.";
  }

  if (message.includes("SELL invalid sources")) {
    return "The sell quote contains invalid liquidity sources.";
  }

  if (message.includes("SELL quote geçerli ETH miktarı döndürmedi")) {
    return "The sell quote did not return a valid amount.";
  }

  return null;
}

async function sendRobinhoodSafetyWarning({
  tokenAddress,
  tokenSymbol,
  warning,
  tradeAmountUsd = null,
  expectedSellUsd = null,
  minimumSellUsd = null,
  sellLossPercent = null,
}) {
  const warningKey =
    ROBINHOOD_CHAIN_NAME + ":" + String(tokenAddress).toLowerCase();
  const previousWarningAt = recentSafetyWarningTokens.get(warningKey);

  if (
    previousWarningAt &&
    Date.now() - previousWarningAt < SAFETY_WARNING_DEDUPE_MS
  ) {
    console.log("ℹ️ Robinhood safety uyarısı tekrar gönderilmedi.");
    return;
  }

  const channelId = process.env.TELEGRAM_SIGNAL_CHAT_ID;

  if (!channelId) {
    console.log("⚠️ Safety uyarısı için TELEGRAM_SIGNAL_CHAT_ID tanımlı değil.");
    return;
  }

  const quoteDetails = Number.isFinite(Number(expectedSellUsd))
    ? `\n💵 Estimated sell value: ${formatUsd(expectedSellUsd)}\n🧾 Minimum accepted: ${formatUsd(minimumSellUsd)}\n📉 Estimated loss: ${Number(sellLossPercent).toFixed(2)}%\n`
    : "";

  const message = `
⚠️ <b>ROBINHOOD TOKEN WARNING</b>

🪙 Token: <b>$${escapeTelegramHtml(tokenSymbol || "UNKNOWN")}</b>
📍 Address: <code>${escapeTelegramHtml(tokenAddress)}</code>

<b>Warning:</b> ${escapeTelegramHtml(warning)}
${tradeAmountUsd !== null ? `💰 Checked amount: ${formatUsd(tradeAmountUsd)}\n` : ""}${quoteDetails}
🔗 <a href="https://dexscreener.com/robinhood/${tokenAddress}">DEXSCREENER</a>
`;

  try {
    await sendTelegramMessage(message, { chatId: channelId });
    console.log(`📱 Robinhood safety uyarısı kanala gönderildi: ${tokenAddress}`);
  } catch (error) {
    console.log("⚠️ Robinhood safety Telegram uyarısı gönderilemedi:", error.message);
  }
}

async function inspectRobinhoodSignalSafety({ tokenAddress, tokenSymbol }) {
  const tradeAmountUsd = getTradeAmountUsd();
  const walletAddress = await getWalletAddress();
  const ethConversion = await usdToEth(tradeAmountUsd);

  const buyQuote = await getRobinhoodQuote({
    buyToken: tokenAddress,
    sellAmountEth: ethConversion.ethAmount.toFixed(18),
    taker: walletAddress,
  });

  try {
    return await checkRobinhoodBuySafety({
      tokenAddress,
      tokenSymbol,
      walletAddress,
      tradeAmountUsd,
      buyQuote,
    });
  } catch (error) {
    const warning = getTokenSafetyWarning(error.message);

    if (!warning) {
      throw error;
    }

    return {
      passed: false,
      reason: "SELL_QUOTE_UNSAFE",
      warning,
      tradeAmountUsd,
    };
  }
}

async function inspectSignalBuySafety({ chainId, tokenAddress, tokenSymbol }) {
  if (chainId === ROBINHOOD_CHAIN_NAME) {
    return await inspectRobinhoodSignalSafety({ tokenAddress, tokenSymbol });
  }

  return null;
}

async function sendSignalSafetyWarning({
  chainId,
  tokenAddress,
  tokenSymbol,
  warning,
  tradeAmountUsd = null,
  expectedSellUsd = null,
  minimumSellUsd = null,
  sellLossPercent = null,
}) {
  const channelId = process.env.TELEGRAM_SIGNAL_CHAT_ID;

  if (!channelId) {
    console.log("⚠️ Safety uyarısı için TELEGRAM_SIGNAL_CHAT_ID tanımlı değil.");
    return;
  }

  const details = [];

  if (tradeAmountUsd !== null) {
    details.push("💰 Checked amount: " + formatUsd(tradeAmountUsd));
  }

  if (Number.isFinite(Number(expectedSellUsd))) {
    details.push("💵 Estimated sell value: " + formatUsd(expectedSellUsd));
    details.push("🧾 Minimum accepted: " + formatUsd(minimumSellUsd));
    details.push(
      "📉 Estimated loss: " + Number(sellLossPercent).toFixed(2) + "%"
    );
  }

  const message = [
    "⚠️ <b>" +
      escapeTelegramHtml(String(chainId || "UNKNOWN").toUpperCase()) +
      " TOKEN WARNING</b>",
    "",
    "🪙 Token: <b>$" + escapeTelegramHtml(tokenSymbol || "UNKNOWN") + "</b>",
    "📍 Address: <code>" + escapeTelegramHtml(tokenAddress) + "</code>",
    "",
    "<b>Warning:</b> " + escapeTelegramHtml(warning),
    ...details,
    "",
    '🔗 <a href="https://dexscreener.com/' +
      escapeTelegramHtml(chainId) +
      "/" +
      escapeTelegramHtml(tokenAddress) +
      '">DEXSCREENER</a>',
  ].join("\n");

  try {
    await sendTelegramMessage(message, { chatId: channelId });
    recentSafetyWarningTokens.set(
      String(chainId) + ":" + String(tokenAddress).toLowerCase(),
      Date.now()
    );
    console.log("📱 Signal safety uyarısı kanala gönderildi: " + tokenAddress);
  } catch (error) {
    console.log(
      "⚠️ Signal safety Telegram uyarısı gönderilemedi:",
      error.message
    );
  }
}

function assertRobinhood(chainId) {
  if (chainId !== ROBINHOOD_CHAIN_NAME) {
    throw new Error(
      `Real trade sadece Robinhood Chain için aktif. Gelen chain: ${chainId}`
    );
  }
}

function getTradeAmountUsd() {
  if (!Number.isFinite(REAL_TRADE_AMOUNT_USD) || REAL_TRADE_AMOUNT_USD <= 0) {
    throw new Error("REAL_TRADE_AMOUNT_USD geçersiz.");
  }

  if (REAL_TRADE_AMOUNT_USD > HARD_MAX_TRADE_USD) {
    throw new Error(
      `Real trade miktarı $${HARD_MAX_TRADE_USD} hard cap'i aşamaz.`
    );
  }

  return REAL_TRADE_AMOUNT_USD;
}

async function getWalletAddress() {
  return await wallet.getAddress();
}

async function getWalletEthBalance() {
  const address = await wallet.getAddress();

  return await provider.getBalance(address);
}

function calculatePnl({
  entryUsd,
  entryMarketCap,
  currentMarketCap,
  realizedSellUsd = 0,
  takeProfit2x = false,
}) {
  if (!entryUsd || !entryMarketCap || !currentMarketCap) {
    return {
      pnlUsd: 0,
      pnlPercent: 0,
    };
  }

  // Market cap değişimini token fiyat değişimi olarak kullanıyoruz
  const currentValue = entryUsd * (currentMarketCap / entryMarketCap);

  // 2X'te pozisyonun tamamı satıldığı için kalan token yok.
  const remainingRatio = takeProfit2x ? 0 : 1;

  const remainingValue = currentValue * remainingRatio;

  const totalValue = Number(realizedSellUsd) + remainingValue;

  const pnlUsd = totalValue - entryUsd;

  const pnlPercent = (pnlUsd / entryUsd) * 100;

  return {
    pnlUsd,
    pnlPercent,
  };
}

// ==========================================
// REAL BUY
// ==========================================

async function executeRealBuy({
  chainId,
  tokenAddress,
  tokenSymbol,
  signalId,
  signalCreatedAt,
  score,
  entryMarketCap,
}) {
  // ==========================================
  // BUY START LOG
  // ==========================================

  await logTrade({
    level: "INFO",
    stage: "BUY_START",
    chainId,
    tokenAddress,
    tokenSymbol,
    message: "Real BUY işlemi başlatıldı.",
    details: {
      signalId: signalId || null,
      score: score ?? null,
      entryMarketCap: entryMarketCap ?? null,
    },
  });

  // ==========================================
  // SOLANA ROUTER
  // ==========================================

  if (chainId === "solana") {
    await logTrade({
      level: "INFO",
      stage: "SOLANA_BUY",
      chainId,
      tokenAddress,
      tokenSymbol,
      message: "Solana BUY router çağrılıyor.",
      details: {
        signalId: signalId || null,
        score: score ?? null,
      },
    });

    try {
      const result = await executeSolanaBuy({
        chainId,
        tokenAddress,
        tokenSymbol,
        signalId,
        signalCreatedAt,
        score,
        entryMarketCap,
      });

      await logTrade({
        level: result?.success ? "SUCCESS" : "INFO",
        stage: result?.success ? "BUY_SUCCESS" : "BUY_RESULT",
        chainId,
        tokenAddress,
        tokenSymbol,
        message: result?.success
          ? "Solana REAL BUY başarılı."
          : "Solana REAL BUY sonucu başarılı değil.",
        details: {
          result,
        },
      });

      return result;
    } catch (error) {
      await logTrade({
        level: "ERROR",
        stage: "BUY_FAILED",
        chainId,
        tokenAddress,
        tokenSymbol,
        message: "Solana REAL BUY başarısız.",
        details: {
          error: error.message,
        },
      });

      throw error;
    }
  }

  // ==========================================
  // ROBINHOOD
  // ==========================================

  assertRobinhood(chainId);

  if (!tokenAddress) {
    throw new Error("tokenAddress gerekli.");
  }

  if (!ethers.isAddress(tokenAddress)) {
    throw new Error(`Geçersiz token adresi: ${tokenAddress}`);
  }

  const tradeAmountUsd = getTradeAmountUsd();

  const walletAddress = await getWalletAddress();

  const tradeKey = `${chainId}:${tokenAddress.toLowerCase()}`;

  // ==========================================
  // DUPLICATE BUY GUARD
  // ==========================================

  if (activeBuys.has(tradeKey)) {
    await logTrade({
      level: "WARN",
      stage: "BUY_SKIPPED",
      chainId,
      tokenAddress,
      tokenSymbol,
      message: "Aynı token için zaten aktif BUY hazırlanıyor.",
      details: {
        reason: "ACTIVE_BUY_EXISTS",
      },
    });

    throw new Error(
      `Bu token için zaten aktif BUY işlemi hazırlanıyor: ${tokenAddress}`
    );
  }

  activeBuys.add(tradeKey);

  // BUY'ın başlatıldığı gerçek zaman
  const buyRequestedAt = new Date();

  // Sinyal → BUY süresi
  let signalToBuySeconds = null;

  if (signalCreatedAt) {
    const signalTime = new Date(signalCreatedAt).getTime();

    const buyTime = buyRequestedAt.getTime();

    if (Number.isFinite(signalTime) && Number.isFinite(buyTime)) {
      signalToBuySeconds = (buyTime - signalTime) / 1000;

      if (signalToBuySeconds < 0) {
        signalToBuySeconds = null;
      }
    }
  }

  try {
    // ==========================================
    // BUY CHECK LOG
    // ==========================================

    await logTrade({
      level: "INFO",
      stage: "BUY_CHECK",
      chainId,
      tokenAddress,
      tokenSymbol,
      message: "Robinhood REAL BUY kontrolü başladı.",
      details: {
        signalId: signalId || null,
        score: score ?? null,
        tradeAmountUsd,
        walletAddress,
        signalToBuySeconds,
      },
    });

    // ==========================================
    // TERMINAL
    // ==========================================

    console.log("");
    console.log("================================");
    console.log("💰 WHIZPER REAL BUY");
    console.log("================================");

    console.log("Chain:", chainId);
    console.log("Token:", tokenSymbol || "UNKNOWN");
    console.log("Address:", tokenAddress);
    console.log("Signal ID:", signalId || "N/A");
    console.log("Score:", score ?? "N/A");
    console.log("Wallet:", walletAddress);
    console.log("Target USD:", `$${tradeAmountUsd}`);

    console.log(
      "Signal → BUY:",
      signalToBuySeconds !== null
        ? `${signalToBuySeconds.toFixed(2)} sec`
        : "N/A"
    );

    // ==========================================
    // EXISTING POSITION CHECK
    // ==========================================
    // ÖNEMLİ:
    // Transaction göndermeden ÖNCE kontrol ediyoruz.
    // ==========================================

    await logTrade({
      level: "INFO",
      stage: "POSITION_CHECK",
      chainId,
      tokenAddress,
      tokenSymbol,
      message: "Mevcut aktif real position kontrol ediliyor.",
      details: {
        statuses: ["OPEN", "DRY_RUN"],
      },
    });

    const { data: existingPosition, error: existingPositionError } =
      await supabase
        .from("real_positions")
        .select("id, status, tx_hash")
        .eq("chain_id", chainId)
        .eq("token_address", tokenAddress)
        .in("status", ["OPEN", "DRY_RUN"])
        .limit(1)
        .maybeSingle();

    if (existingPositionError) {
      throw new Error(
        `Mevcut real position kontrolü başarısız: ${existingPositionError.message}`
      );
    }

    if (existingPosition) {
      await logTrade({
        level: "WARN",
        stage: "BUY_SKIPPED",
        chainId,
        tokenAddress,
        tokenSymbol,
        message: "Token için zaten aktif position mevcut.",
        details: {
          reason: "EXISTING_POSITION",
          positionId: existingPosition.id,
          status: existingPosition.status,
          txHash: existingPosition.tx_hash || null,
        },
      });

      console.log("");
      console.log("⚪ BUY ATLANDI");
      console.log(
        `Bu token için zaten aktif position var. Position ID: ${existingPosition.id}`
      );

      return {
        success: false,
        skipped: true,
        reason: "EXISTING_POSITION",
        positionId: existingPosition.id,
      };
    }

    // ==========================================
    // ETH/USD → ETH AMOUNT
    // ==========================================

    await logTrade({
      level: "INFO",
      stage: "ETH_CONVERSION",
      chainId,
      tokenAddress,
      tokenSymbol,
      message: "USD → ETH dönüşümü yapılıyor.",
      details: {
        tradeAmountUsd,
      },
    });

    const ethConversion = await usdToEth(tradeAmountUsd);

    const sellAmountEth = ethConversion.ethAmount.toFixed(18);

    console.log("ETH/USD:", `$${ethConversion.ethUsdPrice}`);
    console.log("Calculated ETH:", sellAmountEth);

    await logTrade({
      level: "INFO",
      stage: "ETH_CONVERSION",
      chainId,
      tokenAddress,
      tokenSymbol,
      message: "USD → ETH dönüşümü tamamlandı.",
      details: {
        tradeAmountUsd,
        ethUsdPrice: ethConversion.ethUsdPrice,
        sellAmountEth,
      },
    });

    // ==========================================
    // WALLET BALANCE
    // ==========================================

    await logTrade({
      level: "INFO",
      stage: "WALLET_CHECK",
      chainId,
      tokenAddress,
      tokenSymbol,
      message: "Wallet ETH bakiyesi kontrol ediliyor.",
      details: {
        walletAddress,
      },
    });

    const walletBalanceWei = await getWalletEthBalance();

    const walletBalanceEth = Number(ethers.formatEther(walletBalanceWei));

    console.log("Wallet ETH:", walletBalanceEth);

    if (!Number.isFinite(walletBalanceEth)) {
      throw new Error("Wallet ETH balance okunamadı.");
    }

    await logTrade({
      level: "INFO",
      stage: "WALLET_CHECK",
      chainId,
      tokenAddress,
      tokenSymbol,
      message: "Wallet ETH bakiyesi okundu.",
      details: {
        walletAddress,
        walletBalanceEth,
      },
    });

    // ==========================================
    // 0x QUOTE
    // ==========================================

    console.log("");
    console.log("⏳ 0x quote alınıyor...");

    await logTrade({
      level: "INFO",
      stage: "QUOTE",
      chainId,
      tokenAddress,
      tokenSymbol,
      message: "0x BUY quote isteniyor.",
      details: {
        sellAmountEth,
        walletAddress,
      },
    });

    const quote = await getRobinhoodQuote({
      buyToken: tokenAddress,
      sellAmountEth,
      taker: walletAddress,
    });

    // ==========================================
    // ROBINHOOD BUY SAFETY CHECK
    // ==========================================

    let buySafety;

    try {
      buySafety = await checkRobinhoodBuySafety({
        tokenAddress,
        tokenSymbol,
        walletAddress,
        tradeAmountUsd,
        buyQuote: quote,
      });
    } catch (error) {
      const warning = getTokenSafetyWarning(error.message);

      if (warning) {
        await sendRobinhoodSafetyWarning({
          tokenAddress,
          tokenSymbol,
          warning,
          tradeAmountUsd,
        });
      }

      throw error;
    }

    await logTrade({
      level: buySafety.passed ? "INFO" : "WARN",

      stage: "BUY_SAFETY",

      chainId,
      tokenAddress,
      tokenSymbol,

      message: buySafety.passed
        ? "Robinhood BUY safety check başarılı."
        : "Robinhood BUY safety check başarısız.",

      details: {
        reason: buySafety.reason,

        tradeAmountUsd: buySafety.tradeAmountUsd,

        expectedSellEth: buySafety.expectedSellEth,

        expectedSellUsd: buySafety.expectedSellUsd,

        minimumSellUsd: buySafety.minimumSellUsd,

        sellLossPercent: buySafety.sellLossPercent,

        reverseQuoteHasBalanceIssue: buySafety.reverseQuoteHasBalanceIssue,

        reverseQuoteSimulationIncomplete:
          buySafety.reverseQuoteSimulationIncomplete,
      },
    });

    if (!buySafety.passed) {
      console.log("");
      console.log("❌ BUY SAFETY FAILED");
      console.log("Reason:", buySafety.reason);

      await sendRobinhoodSafetyWarning({
        tokenAddress,
        tokenSymbol,
        warning: "The sell quote is below the minimum accepted value.",
        tradeAmountUsd: buySafety.tradeAmountUsd,
        expectedSellUsd: buySafety.expectedSellUsd,
        minimumSellUsd: buySafety.minimumSellUsd,
        sellLossPercent: buySafety.sellLossPercent,
      });

      return {
        success: false,
        skipped: true,

        reason: buySafety.reason,

        tradeAmountUsd: buySafety.tradeAmountUsd,

        expectedSellEth: buySafety.expectedSellEth,

        expectedSellUsd: buySafety.expectedSellUsd,

        minimumSellUsd: buySafety.minimumSellUsd,

        sellLossPercent: buySafety.sellLossPercent,

        reverseQuoteHasBalanceIssue: buySafety.reverseQuoteHasBalanceIssue,

        reverseQuoteSimulationIncomplete:
          buySafety.reverseQuoteSimulationIncomplete,
      };
    }

    if (!quote) {
      throw new Error("0x quote boş döndü.");
    }

    await logTrade({
      level: "INFO",
      stage: "QUOTE",
      chainId,
      tokenAddress,
      tokenSymbol,
      message: "0x BUY quote başarıyla alındı.",
      details: {
        liquidityAvailable: quote.liquidityAvailable ?? null,
        buyAmount: quote.buyAmount ?? null,
        minBuyAmount: quote.minBuyAmount ?? null,
      },
    });

    // ==========================================
    // BUY QUALITY CHECK
    // ==========================================

    const expectedTokenAmount = Number(quote.buyAmountFormatted);

    if (!Number.isFinite(expectedTokenAmount) || expectedTokenAmount <= 0) {
      throw new Error("0x quote geçerli token miktarı döndürmedi.");
    }

    // Token'ın güncel fiyatını al
    const pairs = await getTokenPairs(chainId, tokenAddress);

    if (!pairs || pairs.length === 0) {
      throw new Error("BUY quality check için token pair bulunamadı.");
    }

    const pair = selectBestPair(pairs, chainId, tokenAddress);

    if (!pair) {
      throw new Error("Uygun market pair'i bulunamadı.");
    }

    const tokenPriceUsd = Number(pair.priceUsd);

    if (!Number.isFinite(tokenPriceUsd) || tokenPriceUsd <= 0) {
      throw new Error("BUY quality check için token USD fiyatı alınamadı.");
    }

    // 0x'in vereceği tokenların yaklaşık USD değeri
    const expectedOutputUsd = expectedTokenAmount * tokenPriceUsd;

    // $3 işlem için minimum kabul: $2.20
    const minimumExpectedOutputUsd = tradeAmountUsd * (2.2 / 3);

    const expectedLossPercent =
      ((tradeAmountUsd - expectedOutputUsd) / tradeAmountUsd) * 100;

    console.log("");
    console.log("================================");
    console.log("🛡️ BUY QUALITY CHECK");
    console.log("================================");

    console.log("Trade amount:", `$${tradeAmountUsd.toFixed(2)}`);

    console.log("Expected token amount:", expectedTokenAmount);

    console.log("Token price:", `$${tokenPriceUsd}`);

    console.log("Expected output:", `$${expectedOutputUsd.toFixed(4)}`);

    console.log("Minimum output:", `$${minimumExpectedOutputUsd.toFixed(2)}`);

    console.log("Expected loss:", `${expectedLossPercent.toFixed(2)}%`);

    await logTrade({
      level: "INFO",
      stage: "BUY_QUALITY",
      chainId,
      tokenAddress,
      tokenSymbol,
      message: "BUY quality check hesaplandı.",
      details: {
        tradeAmountUsd,
        expectedTokenAmount,
        tokenPriceUsd,
        expectedOutputUsd,
        minimumExpectedOutputUsd,
        expectedLossPercent,
      },
    });

    // ==========================================
    // BUY BLOCK
    // ==========================================

    if (
      !Number.isFinite(expectedOutputUsd) ||
      expectedOutputUsd < minimumExpectedOutputUsd
    ) {
      console.log("");
      console.log("❌ BUY İPTAL EDİLDİ");

      console.log(
        `Expected output $${expectedOutputUsd.toFixed(4)} ` +
          `< minimum $${minimumExpectedOutputUsd.toFixed(2)}`
      );

      await logTrade({
        level: "WARN",
        stage: "BUY_SKIPPED",
        chainId,
        tokenAddress,
        tokenSymbol,
        message: "BUY quality check başarısız olduğu için BUY atlandı.",
        details: {
          reason: "EXPECTED_OUTPUT_TOO_LOW",
          score: score ?? null,
          tradeAmountUsd,
          expectedTokenAmount,
          tokenPriceUsd,
          expectedOutputUsd,
          minimumExpectedOutputUsd,
          expectedLossPercent,
        },
      });

      return {
        success: false,
        skipped: true,
        reason: "EXPECTED_OUTPUT_TOO_LOW",

        tradeAmountUsd,
        expectedTokenAmount,
        tokenPriceUsd,
        expectedOutputUsd,
        minimumExpectedOutputUsd,
        expectedLossPercent,
      };
    }

    console.log("");
    console.log("✅ BUY QUALITY CHECK PASSED");

    console.log(
      `Expected output $${expectedOutputUsd.toFixed(4)} ` +
        `>= minimum $${minimumExpectedOutputUsd.toFixed(2)}`
    );

    await logTrade({
      level: "INFO",
      stage: "BUY_QUALITY",
      chainId,
      tokenAddress,
      tokenSymbol,
      message: "BUY quality check başarılı.",
      details: {
        expectedOutputUsd,
        minimumExpectedOutputUsd,
        expectedLossPercent,
      },
    });

    // ==========================================
    // QUOTE ISSUES
    // ==========================================

    if (quote.issues) {
      if (quote.issues.balance) {
        throw new Error(
          `0x balance problemi: ${JSON.stringify(quote.issues.balance)}`
        );
      }

      if (quote.issues.allowance) {
        throw new Error(
          `0x allowance problemi: ${JSON.stringify(quote.issues.allowance)}`
        );
      }

      if (quote.issues.simulationIncomplete === true) {
        throw new Error("0x transaction simulation tamamlanamadı.");
      }

      if (
        Array.isArray(quote.issues.invalidSourcesPassed) &&
        quote.issues.invalidSourcesPassed.length > 0
      ) {
        throw new Error(
          `0x invalid sources: ${JSON.stringify(
            quote.issues.invalidSourcesPassed
          )}`
        );
      }
    }

    // ==========================================
    // TRANSACTION VALIDATION
    // ==========================================

    const tx = quote.transaction;

    if (!tx) {
      throw new Error("0x quote transaction döndürmedi.");
    }

    if (!tx.to) {
      throw new Error("0x transaction.to bulunamadı.");
    }

    if (!tx.data) {
      throw new Error("0x transaction.data bulunamadı.");
    }

    if (tx.value === undefined || tx.value === null) {
      throw new Error("0x transaction.value bulunamadı.");
    }

    const transactionValue = BigInt(tx.value);

    const requestedEthWei = ethers.parseEther(sellAmountEth);

    if (transactionValue !== requestedEthWei) {
      throw new Error(
        `Transaction value beklenen ETH miktarıyla uyuşmuyor. ` +
          `Beklenen: ${requestedEthWei.toString()} ` +
          `Gelen: ${transactionValue.toString()}`
      );
    }

    await logTrade({
      level: "INFO",
      stage: "TRANSACTION_VALIDATION",
      chainId,
      tokenAddress,
      tokenSymbol,
      message: "0x transaction temel kontrollerden geçti.",
      details: {
        transactionTo: tx.to,
        transactionValue: tx.value,
      },
    });

    // ==========================================
    // GAS CHECK
    // ==========================================

    let gasLimit;
    let gasPrice;

    if (tx.gas) {
      gasLimit = BigInt(tx.gas);
    }

    if (tx.gasPrice) {
      gasPrice = BigInt(tx.gasPrice);
    }

    let estimatedGasCost = 0n;

    if (gasLimit !== undefined && gasPrice !== undefined) {
      estimatedGasCost = gasLimit * gasPrice;

      console.log(
        "Estimated gas:",
        ethers.formatEther(estimatedGasCost),
        "ETH"
      );

      const totalRequired = transactionValue + estimatedGasCost;

      if (walletBalanceWei < totalRequired) {
        throw new Error("Wallet ETH bakiyesi BUY + gas için yetersiz.");
      }
    }

    await logTrade({
      level: "INFO",
      stage: "GAS_CHECK",
      chainId,
      tokenAddress,
      tokenSymbol,
      message: "Gas kontrolü tamamlandı.",
      details: {
        gasLimit: tx.gas ?? null,
        gasPrice: tx.gasPrice ?? null,
        estimatedGasCost: ethers.formatEther(estimatedGasCost),
        walletBalanceEth,
      },
    });

    // ==========================================
    // QUOTE INFO
    // ==========================================

    console.log("");
    console.log("========== 0x QUOTE ==========");

    console.log("Liquidity:", quote.liquidityAvailable);

    console.log("Buy amount:", quote.buyAmount);

    console.log("Min buy amount:", quote.minBuyAmount);

    console.log("Transaction to:", tx.to);

    console.log("Transaction value:", tx.value);

    console.log("Gas:", tx.gas);

    console.log("Gas price:", tx.gasPrice);

    // ==========================================
    // DRY RUN
    // ==========================================

    if (!REAL_TRADE_ENABLED) {
      console.log("");
      console.log("🟡 REAL_TRADE_ENABLED=false");

      console.log("🟡 TRANSACTION GÖNDERİLMEDİ.");

      console.log("🟡 Quote başarılı. Real BUY hazır.");

      await logTrade({
        level: "WARN",
        stage: "DRY_RUN",
        chainId,
        tokenAddress,
        tokenSymbol,
        message: "REAL_TRADE_ENABLED=false. Transaction gönderilmedi.",
        details: {
          tradeAmountUsd,
          sellAmountEth,
          buyAmount: quote.buyAmount,
          minBuyAmount: quote.minBuyAmount,
        },
      });

      // ========================================
      // DRY RUN → SUPABASE
      // ========================================

      const { data, error } = await supabase
        .from("real_positions")
        .insert({
          signal_id: signalId || null,

          chain_id: chainId,
          token_address: tokenAddress,
          token_symbol: tokenSymbol || null,

          entry_score: score ?? null,

          signal_created_at: signalCreatedAt || null,

          buy_requested_at: buyRequestedAt.toISOString(),

          buy_confirmed_at: null,

          signal_to_buy_seconds: signalToBuySeconds,

          signal_to_buy_confirmed_seconds: null,

          entry_eth_amount: sellAmountEth,
          entry_usd_amount: tradeAmountUsd,

          token_amount: quote.buyAmount ? Number(quote.buyAmount) : null,

          entry_market_cap: entryMarketCap ?? null,

          current_market_cap: entryMarketCap,
          max_market_cap: entryMarketCap,
          max_change_percent: 0,
          current_change_percent: 0,

          tx_hash: null,
          status: "OPEN",

          closed_at: null,
          exit_tx_hash: null,

          pnl_usd: 0,
          pnl_percent: 0,
          realized_sell_usd: 0,

          stop_loss: false,
          take_profit_50: false,
          take_profit_2x: false,
        })
        .select()
        .single();

      if (error) {
        throw new Error(`Real position DRY_RUN kayıt hatası: ${error.message}`);
      }

      console.log("");
      console.log("💾 DRY RUN real_positions kaydedildi.");

      console.log("Position ID:", data.id);

      await logTrade({
        level: "INFO",
        stage: "DRY_RUN",
        chainId,
        tokenAddress,
        tokenSymbol,
        message: "DRY RUN position Supabase'e kaydedildi.",
        details: {
          positionId: data.id,
        },
      });

      return {
        success: false,
        dryRun: true,

        positionId: data.id,

        chainId,
        tokenAddress,
        tokenSymbol: tokenSymbol || null,

        signalId: signalId || null,

        score: score ?? null,

        tradeAmountUsd,

        ethUsdPrice: ethConversion.ethUsdPrice,

        sellAmountEth,

        buyAmount: quote.buyAmount,

        minBuyAmount: quote.minBuyAmount,

        signalToBuySeconds,

        transactionTo: tx.to,

        transactionValue: tx.value,
      };
    }

    // ==========================================
    // REAL TRANSACTION
    // ==========================================

    console.log("");
    console.log("🔴 REAL_TRADE_ENABLED=true");

    console.log("🚨 GERÇEK TRANSACTION GÖNDERİLİYOR...");

    await logTrade({
      level: "WARN",
      stage: "TRANSACTION_EXECUTE",
      chainId,
      tokenAddress,
      tokenSymbol,
      message: "GERÇEK transaction wallet'a gönderiliyor.",
      details: {
        tradeAmountUsd,
        transactionTo: tx.to,
        transactionValue: tx.value,
      },
    });

    const transactionRequest = {
      to: tx.to,
      data: tx.data,
      value: BigInt(tx.value),
    };

    if (tx.gas) {
      transactionRequest.gasLimit = BigInt(tx.gas);
    }

    if (tx.gasPrice) {
      transactionRequest.gasPrice = BigInt(tx.gasPrice);
    }

    // ==========================================
    // SEND
    // ==========================================

    const sentTransaction = await wallet.sendTransaction(transactionRequest);

    console.log("");
    console.log("📤 Transaction gönderildi.");

    console.log("TX Hash:", sentTransaction.hash);

    await logTrade({
      level: "INFO",
      stage: "TRANSACTION_SENT",
      chainId,
      tokenAddress,
      tokenSymbol,
      message: "Transaction blockchain'e gönderildi.",
      details: {
        txHash: sentTransaction.hash,
        tradeAmountUsd,
      },
    });

    // ==========================================
    // WAIT CONFIRMATION
    // ==========================================

    console.log("⏳ Receipt bekleniyor...");

    await logTrade({
      level: "INFO",
      stage: "TRANSACTION_CONFIRMATION",
      chainId,
      tokenAddress,
      tokenSymbol,
      message: "Transaction confirmation bekleniyor.",
      details: {
        txHash: sentTransaction.hash,
      },
    });

    const receipt = await sentTransaction.wait();

    if (!receipt) {
      throw new Error("Transaction receipt alınamadı.");
    }

    if (receipt.status !== 1) {
      throw new Error(`Transaction başarısız. Status: ${receipt.status}`);
    }

    const buyConfirmedAt = new Date();

    let signalToBuyConfirmedSeconds = null;

    if (signalCreatedAt) {
      const signalTime = new Date(signalCreatedAt).getTime();

      const confirmedTime = buyConfirmedAt.getTime();

      if (Number.isFinite(signalTime) && Number.isFinite(confirmedTime)) {
        signalToBuyConfirmedSeconds = (confirmedTime - signalTime) / 1000;

        if (signalToBuyConfirmedSeconds < 0) {
          signalToBuyConfirmedSeconds = null;
        }
      }
    }

    await logTrade({
      level: "INFO",
      stage: "TRANSACTION_CONFIRMED",
      chainId,
      tokenAddress,
      tokenSymbol,
      message: "Transaction başarıyla confirm edildi.",
      details: {
        txHash: receipt.hash,
        blockNumber: receipt.blockNumber,
        signalToBuyConfirmedSeconds,
      },
    });

    // ==========================================
    // REAL POSITION → SUPABASE
    // ==========================================

    const { data, error } = await supabase
      .from("real_positions")
      .insert({
        signal_id: signalId || null,

        chain_id: chainId,
        token_address: tokenAddress,
        token_symbol: tokenSymbol || null,

        entry_score: score ?? null,

        signal_created_at: signalCreatedAt || null,

        buy_requested_at: buyRequestedAt.toISOString(),

        buy_confirmed_at: buyConfirmedAt.toISOString(),

        signal_to_buy_seconds: signalToBuySeconds,

        signal_to_buy_confirmed_seconds: signalToBuyConfirmedSeconds,

        entry_eth_amount: sellAmountEth,

        entry_usd_amount: tradeAmountUsd,

        token_amount: quote.buyAmount ? Number(quote.buyAmount) : null,

        entry_market_cap: entryMarketCap ?? null,
        current_market_cap: entryMarketCap ?? null,
        max_market_cap: entryMarketCap ?? null,
        max_change_percent: 0,
        current_change_percent: 0,

        tx_hash: receipt.hash,

        status: "OPEN",

        closed_at: null,
        exit_tx_hash: null,

        pnl_usd: null,
        pnl_percent: null,

        stop_loss: false,
        take_profit_50: false,
        take_profit_2x: false,
      })
      .select()
      .single();

    if (error) {
      throw new Error(`Real position kayıt hatası: ${error.message}`);
    }

    await logTrade({
      level: "SUCCESS",
      stage: "POSITION_SAVED",
      chainId,
      tokenAddress,
      tokenSymbol,
      message: "Real position Supabase'e kaydedildi.",
      details: {
        positionId: data.id,
        txHash: receipt.hash,
        status: "OPEN",
      },
    });

    // ==========================================
    // TELEGRAM REAL BUY
    // ==========================================
    function getGmgnChain(chainId) {
      if (chainId === "solana") {
        return "sol";
      }

      return chainId;
    }

    const buyTelegramMessage = `
🟢 <b>WHIZPER REAL BUY</b>

🪙 <b>$${tokenSymbol || "UNKNOWN"}</b>

⛓ Chain: ${chainId}

⭐ Score: <b>${score ?? "N/A"}/100</b>

💰 Buy Amount: <b>$${tradeAmountUsd.toFixed(2)}</b>

📊 Entry MCAP: ${
      entryMarketCap
        ? `$${Number(entryMarketCap).toLocaleString("en-US", {
            maximumFractionDigits: 2,
          })}`
        : "N/A"
    }

⏱ Signal → BUY: ${
      signalToBuySeconds !== null
        ? `${signalToBuySeconds.toFixed(2)} sec`
        : "N/A"
    }

⏱ Signal → Confirmed: ${
      signalToBuyConfirmedSeconds !== null
        ? `${signalToBuyConfirmedSeconds.toFixed(2)} sec`
        : "N/A"
    }

📤 <b>TX</b>
<code>${receipt.hash}</code>

📦 Block: ${receipt.blockNumber}

🔗[GMGN](https://gmgn.ai/${getGmgnChain(signal.chain_id)}/token/${
      signal.token_address
    }
`;

    try {
      await sendTelegramMessage(buyTelegramMessage);

      await logTrade({
        level: "INFO",
        stage: "TELEGRAM",
        chainId,
        tokenAddress,
        tokenSymbol,
        message: "REAL BUY Telegram bildirimi gönderildi.",
        details: {
          txHash: receipt.hash,
        },
      });

      console.log("📱 REAL BUY Telegram bildirimi gönderildi.");
    } catch (telegramError) {
      console.log(
        "⚠️ REAL BUY Telegram bildirimi gönderilemedi:",
        telegramError.message
      );

      await logTrade({
        level: "WARN",
        stage: "TELEGRAM",
        chainId,
        tokenAddress,
        tokenSymbol,
        message: "REAL BUY başarılı fakat Telegram bildirimi gönderilemedi.",
        details: {
          txHash: receipt.hash,
          error: telegramError.message,
        },
      });
    }

    // ==========================================
    // SUCCESS
    // ==========================================

    console.log("");
    console.log("================================");

    console.log("✅ REAL BUY BAŞARILI");

    console.log("================================");

    console.log("Position ID:", data.id);

    console.log("TX Hash:", receipt.hash);

    console.log("Block:", receipt.blockNumber);

    console.log(
      "Signal → BUY:",
      signalToBuySeconds !== null
        ? `${signalToBuySeconds.toFixed(2)} sec`
        : "N/A"
    );

    console.log(
      "Signal → CONFIRMED:",
      signalToBuyConfirmedSeconds !== null
        ? `${signalToBuyConfirmedSeconds.toFixed(2)} sec`
        : "N/A"
    );

    await logTrade({
      level: "SUCCESS",
      stage: "BUY_SUCCESS",
      chainId,
      tokenAddress,
      tokenSymbol,
      message: "REAL BUY başarıyla tamamlandı.",
      details: {
        positionId: data.id,
        txHash: receipt.hash,
        blockNumber: receipt.blockNumber,
        score: score ?? null,
        tradeAmountUsd,
        signalToBuySeconds,
        signalToBuyConfirmedSeconds,
      },
    });

    return {
      success: true,
      dryRun: false,

      positionId: data.id,

      chainId,
      tokenAddress,
      tokenSymbol: tokenSymbol || null,

      signalId: signalId || null,

      score: score ?? null,

      tradeAmountUsd,

      ethUsdPrice: ethConversion.ethUsdPrice,

      sellAmountEth,

      buyAmount: quote.buyAmount,

      minBuyAmount: quote.minBuyAmount,

      transactionHash: receipt.hash,

      blockNumber: receipt.blockNumber,

      signalToBuySeconds,

      signalToBuyConfirmedSeconds,

      transactionTo: tx.to,

      transactionValue: tx.value,
    };
  } catch (error) {
    // ==========================================
    // FAILED REAL BUY
    // ==========================================

    console.log("");
    console.log("❌ REAL BUY BAŞARISIZ");

    console.log("Token:", tokenSymbol || tokenAddress);

    console.log("Hata:", error.message);

    // ==========================================
    // DASHBOARD LOG
    // ==========================================

    await logTrade({
      level: "ERROR",
      stage: "BUY_FAILED",
      chainId,
      tokenAddress,
      tokenSymbol,
      message: "REAL BUY başarısız oldu.",
      details: {
        signalId: signalId || null,
        score: score ?? null,
        error: error.message,
      },
    });

    // ==========================================
    // TELEGRAM FAILED BUY
    // ==========================================

    try {
      const failedBuyTelegramMessage = `
🔴 <b>WHIZPER REAL BUY FAILED</b>

🪙 <b>$${tokenSymbol || "UNKNOWN"}</b>

⛓ Chain: ${chainId}

⭐ Score: ${score ?? "N/A"}/100

❌ <b>BUY NOT EXECUTED</b>

<b>Error:</b>
<code>${formatTelegramErrorDetail(error.message)}</code>

🔗 [GMGN](https://gmgn.ai/${getGmgnChain(signal.chain_id)}/token/${
        signal.token_address
      }
`;

      await sendTelegramMessage(failedBuyTelegramMessage);

      await logTrade({
        level: "INFO",
        stage: "TELEGRAM",
        chainId,
        tokenAddress,
        tokenSymbol,
        message: "BUY failure Telegram bildirimi gönderildi.",
        details: {
          error: error.message,
        },
      });
    } catch (telegramError) {
      console.log(
        "⚠️ BUY failure Telegram bildirimi gönderilemedi:",
        telegramError.message
      );

      await logTrade({
        level: "WARN",
        stage: "TELEGRAM",
        chainId,
        tokenAddress,
        tokenSymbol,
        message: "BUY failure Telegram bildirimi gönderilemedi.",
        details: {
          error: telegramError.message,
        },
      });
    }

    throw error;
  } finally {
    activeBuys.delete(tradeKey);
  }
}

module.exports = {
  executeRealBuy,
  inspectSignalBuySafety,
  sendSignalSafetyWarning,
};
