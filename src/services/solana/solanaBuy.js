const { PublicKey, VersionedTransaction } = require("@solana/web3.js");

const { logTrade } = require("../tradeLogger");

const { connection, wallet, walletAddress } = require("./solanaWallet");

const { getTokenPairs, selectBestPair } = require("../../api/dexscreener");

const { sendTelegramMessage } = require("../telegram");

const REAL_TRADE_ENABLED =
  String(process.env.REAL_TRADE_ENABLED).toLowerCase() === "true";

const REAL_TRADE_AMOUNT_USD = Number(process.env.REAL_TRADE_AMOUNT_USD || 1);

const HARD_MAX_TRADE_USD = 3;

const JUPITER_API_KEY = process.env.JUPITER_API_KEY;

const JUPITER_API_URL = "https://api.jup.ag/swap/v2";

const SOL_MINT = "So11111111111111111111111111111111111111112";

const MIN_OUTPUT_PERCENT = 0.84;

const activeBuys = new Set();

// ==========================================
// VALIDATION
// ==========================================

function assertSolana(chainId) {
  if (chainId !== "solana") {
    throw new Error(
      `Solana BUY sadece Solana için aktif. Gelen chain: ${chainId}`,
    );
  }
}

function assertTokenAddress(tokenAddress) {
  try {
    return new PublicKey(tokenAddress);
  } catch {
    throw new Error(`Geçersiz Solana token adresi: ${tokenAddress}`);
  }
}

function getTradeAmountUsd() {
  if (!Number.isFinite(REAL_TRADE_AMOUNT_USD) || REAL_TRADE_AMOUNT_USD <= 0) {
    throw new Error("REAL_TRADE_AMOUNT_USD geçersiz.");
  }

  if (REAL_TRADE_AMOUNT_USD > HARD_MAX_TRADE_USD) {
    throw new Error(
      `Real trade miktarı $${HARD_MAX_TRADE_USD} hard cap'i aşamaz.`,
    );
  }

  return REAL_TRADE_AMOUNT_USD;
}

// ==========================================
// JUPITER API
// ==========================================

function getJupiterHeaders() {
  const headers = {
    "Content-Type": "application/json",
  };

  if (JUPITER_API_KEY) {
    headers["x-api-key"] = JUPITER_API_KEY;
  }

  return headers;
}

// ==========================================
// SOL PRICE
// ==========================================

async function getSolPriceUsd() {
  const response = await fetch(`https://api.jup.ag/price/v3?ids=${SOL_MINT}`, {
    headers: getJupiterHeaders(),
  });

  const data = await response.json();

  if (!response.ok) {
    throw new Error(
      `Jupiter SOL price error (${response.status}): ${
        data?.message || JSON.stringify(data)
      }`,
    );
  }

  const price = Number(data?.[SOL_MINT]?.usdPrice);

  if (!Number.isFinite(price) || price <= 0) {
    throw new Error("SOL USD fiyatı alınamadı.");
  }

  return price;
}

// ==========================================
// SOL AMOUNT
// ==========================================

async function getSolAmountForUsd(tradeAmountUsd) {
  const solPriceUsd = await getSolPriceUsd();

  const solAmount = tradeAmountUsd / solPriceUsd;

  const lamports = Math.floor(solAmount * 1_000_000_000);

  if (lamports <= 0) {
    throw new Error("SOL input miktarı geçersiz.");
  }

  return {
    solPriceUsd,
    solAmount,
    lamports,
  };
}

// ==========================================
// JUPITER ORDER
// ==========================================

async function getSolanaBuyOrder({ tokenAddress, tradeAmountUsd }) {
  assertTokenAddress(tokenAddress);

  const { solPriceUsd, solAmount, lamports } =
    await getSolAmountForUsd(tradeAmountUsd);

  const params = new URLSearchParams({
    inputMint: SOL_MINT,
    outputMint: tokenAddress,
    amount: String(lamports),
    taker: walletAddress,
  });

  const response = await fetch(
    `${JUPITER_API_URL}/order?${params.toString()}`,
    {
      method: "GET",
      headers: getJupiterHeaders(),
    },
  );

  const data = await response.json();

  if (!response.ok) {
    throw new Error(
      `Jupiter order error (${response.status}): ${
        data?.error || data?.message || JSON.stringify(data)
      }`,
    );
  }

  if (!data?.transaction) {
    throw new Error("Jupiter order transaction döndürmedi.");
  }

  if (!data?.outAmount) {
    throw new Error("Jupiter order output miktarı döndürmedi.");
  }

  return {
    order: data,
    solPriceUsd,
    solAmount,
    lamports,
  };
}

// ==========================================
// TOKEN DECIMALS
// ==========================================

async function getTokenDecimals(tokenAddress) {
  const result = await connection.getParsedAccountInfo(
    new PublicKey(tokenAddress),
  );

  const decimals = result?.value?.data?.parsed?.info?.decimals;

  if (decimals === undefined || decimals === null) {
    throw new Error("Token decimals alınamadı.");
  }

  return Number(decimals);
}

// ==========================================
// BUY QUALITY CHECK
// ==========================================

async function checkBuyQuality({
  chainId,
  tokenAddress,
  order,
  tradeAmountUsd,
}) {
  const tokenDecimals = await getTokenDecimals(tokenAddress);

  const expectedTokenAmount = Number(order.outAmount) / 10 ** tokenDecimals;

  if (!Number.isFinite(expectedTokenAmount) || expectedTokenAmount <= 0) {
    throw new Error("Jupiter geçerli token miktarı döndürmedi.");
  }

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

  const expectedOutputUsd = expectedTokenAmount * tokenPriceUsd;

  const minimumExpectedOutputUsd = tradeAmountUsd * MIN_OUTPUT_PERCENT;

  const expectedLossPercent =
    ((tradeAmountUsd - expectedOutputUsd) / tradeAmountUsd) * 100;

  console.log("");
  console.log("================================");
  console.log("🛡️ SOLANA BUY QUALITY CHECK");
  console.log("================================");

  console.log("Input:", `$${tradeAmountUsd.toFixed(2)}`);

  console.log("Expected token:", expectedTokenAmount);

  console.log("Token price:", `$${tokenPriceUsd}`);

  console.log("Expected output:", `$${expectedOutputUsd.toFixed(4)}`);

  console.log("Minimum output:", `$${minimumExpectedOutputUsd.toFixed(2)}`);

  console.log("Expected loss:", `${expectedLossPercent.toFixed(2)}%`);

  if (
    !Number.isFinite(expectedOutputUsd) ||
    expectedOutputUsd < minimumExpectedOutputUsd
  ) {
    console.log("❌ SOLANA BUY İPTAL");

    return {
      passed: false,

      tokenDecimals,
      expectedTokenAmount,
      tokenPriceUsd,
      expectedOutputUsd,
      minimumExpectedOutputUsd,
      expectedLossPercent,
    };
  }

  console.log("✅ SOLANA BUY QUALITY CHECK PASSED");

  return {
    passed: true,

    tokenDecimals,
    expectedTokenAmount,
    tokenPriceUsd,
    expectedOutputUsd,
    minimumExpectedOutputUsd,
    expectedLossPercent,
  };
}

// ==========================================
// ACTIVE POSITION CHECK
// ==========================================

async function checkExistingPosition({ chainId, tokenAddress }) {
  const { data, error } = await require("../supabase")
    .supabase.from("real_positions")
    .select("id, status")
    .eq("chain_id", chainId)
    .eq("token_address", tokenAddress)
    .in("status", ["OPEN", "DRY_RUN"])
    .limit(1)
    .maybeSingle();

  if (error) {
    throw new Error(`Aktif position kontrolü başarısız: ${error.message}`);
  }

  return data;
}

// ==========================================
// EXECUTE SOLANA BUY
// ==========================================

async function executeSolanaBuy({
  chainId,
  tokenAddress,
  tokenSymbol,
  signalId,
  signalCreatedAt,
  score,
  entryMarketCap,
}) {
  await logTrade({
    level: "INFO",
    stage: "BUY_START",
    chainId,
    tokenAddress,
    tokenSymbol,
    message: "Solana BUY fonksiyonu başlatıldı.",
    details: {
      signalId,
      score,
      entryMarketCap,
    },
  });
  assertSolana(chainId);
  assertTokenAddress(tokenAddress);

  if (!JUPITER_API_KEY) {
    throw new Error("JUPITER_API_KEY bulunamadı.");
  }

  const tradeAmountUsd = getTradeAmountUsd();

  const tradeKey = `${chainId}:${tokenAddress}`;

  if (activeBuys.has(tradeKey)) {
    throw new Error(`Bu token için zaten BUY hazırlanıyor: ${tokenAddress}`);
  }

  activeBuys.add(tradeKey);

  const buyRequestedAt = new Date();

  try {
    console.log("");
    console.log("================================");
    console.log("🟣 WHIZPER SOLANA REAL BUY");
    console.log("================================");

    console.log("Token:", tokenSymbol || "UNKNOWN");

    console.log("Address:", tokenAddress);

    console.log("Score:", score ?? "N/A");

    console.log("Amount:", `$${tradeAmountUsd}`);

    console.log("Wallet:", walletAddress);

    // ======================================
    // ACTIVE POSITION GUARD
    // ======================================

    const existingPosition = await checkExistingPosition({
      chainId,
      tokenAddress,
    });

    if (existingPosition) {
      throw new Error(
        `Bu token için zaten aktif position var: ${existingPosition.id}`,
      );
    }

    // ======================================
    // WALLET BALANCE
    // ======================================

    const balanceLamports = await connection.getBalance(wallet.publicKey);

    const solBalance = balanceLamports / 1_000_000_000;

    await logTrade({
      level: "INFO",
      stage: "SOL_BALANCE",
      chainId,
      tokenAddress,
      tokenSymbol,
      message: "Solana wallet bakiyesi okundu.",
      details: {
        solBalance,
      },
    });

    console.log("SOL Balance:", solBalance);

    if (solBalance <= 0) {
      throw new Error("Solana wallet'ta SOL bulunmuyor.");
    }

    // ======================================
    // JUPITER ORDER
    // ======================================

    await logTrade({
      level: "INFO",
      stage: "JUPITER_ORDER",
      chainId,
      tokenAddress,
      tokenSymbol,
      message: "Jupiter BUY order isteniyor.",
      details: {
        tradeAmountUsd,
      },
    });

    console.log("⏳ Jupiter order alınıyor...");

    const { order, solPriceUsd, solAmount } = await getSolanaBuyOrder({
      tokenAddress,
      tradeAmountUsd,
    });

    console.log("SOL Price:", `$${solPriceUsd}`);

    console.log("SOL Input:", solAmount);

    console.log("Jupiter output:", order.outAmount);

    // ======================================
    // QUALITY CHECK
    // ======================================

    const quality = await checkBuyQuality({
      chainId,
      tokenAddress,
      order,
      tradeAmountUsd,
    });

    if (!quality.passed) {
      return {
        success: false,
        skipped: true,

        reason: "EXPECTED_OUTPUT_TOO_LOW",

        tradeAmountUsd,

        ...quality,
      };
    }

    // ======================================
    // DRY RUN
    // ======================================

    if (!REAL_TRADE_ENABLED) {
      console.log("🟡 REAL_TRADE_ENABLED=false");

      console.log("🟡 SOLANA TRANSACTION GÖNDERİLMEDİ");

      return {
        success: false,
        dryRun: true,

        chainId,
        tokenAddress,
        tokenSymbol,

        signalId,

        tradeAmountUsd,

        solAmount,
        solPriceUsd,

        ...quality,
      };
    }

    // ======================================
    // DESERIALIZE
    // ======================================

    console.log("🔐 Jupiter transaction deserialize ediliyor...");

    const transaction = VersionedTransaction.deserialize(
      Buffer.from(order.transaction, "base64"),
    );

    // ======================================
    // SIGN
    // ======================================

    transaction.sign([wallet]);

    console.log("✍️ Transaction imzalandı.");

    // ======================================
    // EXECUTE
    // ======================================

    const signedTransaction = Buffer.from(transaction.serialize()).toString(
      "base64",
    );

    console.log("📤 Jupiter execute gönderiliyor...");

    const executeResponse = await fetch(`${JUPITER_API_URL}/execute`, {
      method: "POST",

      headers: getJupiterHeaders(),

      body: JSON.stringify({
        signedTransaction,
        requestId: order.requestId,
      }),
    });

    const executeData = await executeResponse.json();

    if (!executeResponse.ok) {
      throw new Error(
        `Jupiter execute error (${executeResponse.status}): ${
          executeData?.error ||
          executeData?.message ||
          JSON.stringify(executeData)
        }`,
      );
    }

    console.log("Jupiter execute status:", executeData.status);

    if (executeData.status !== "Success") {
      throw new Error(
        `Solana BUY başarısız: ${
          executeData.error || JSON.stringify(executeData)
        }`,
      );
    }

    const transactionSignature = executeData.signature;

    if (!transactionSignature) {
      throw new Error("Jupiter transaction signature döndürmedi.");
    }

    const buyConfirmedAt = new Date();

    console.log("");
    console.log("================================");

    console.log("✅ SOLANA BUY BAŞARILI");

    console.log("TX:", transactionSignature);

    console.log("================================");

    // ======================================
    // REAL TOKEN OUTPUT
    // ======================================

    const actualOutputAmountRaw =
      executeData.outputAmountResult ||
      executeData.totalOutputAmount ||
      order.outAmount;

    const actualTokenAmount =
      Number(actualOutputAmountRaw) / 10 ** quality.tokenDecimals;

    const actualTokenPriceUsd =
      actualTokenAmount > 0 ? tradeAmountUsd / actualTokenAmount : null;

    // ======================================
    // SIGNAL → BUY
    // ======================================

    let signalToBuySeconds = null;

    let signalToBuyConfirmedSeconds = null;

    if (signalCreatedAt) {
      const signalTime = new Date(signalCreatedAt).getTime();

      const requestTime = buyRequestedAt.getTime();

      const confirmedTime = buyConfirmedAt.getTime();

      if (Number.isFinite(signalTime)) {
        signalToBuySeconds = (requestTime - signalTime) / 1000;

        signalToBuyConfirmedSeconds = (confirmedTime - signalTime) / 1000;

        if (signalToBuySeconds < 0) {
          signalToBuySeconds = null;
        }

        if (signalToBuyConfirmedSeconds < 0) {
          signalToBuyConfirmedSeconds = null;
        }
      }
    }

    // ======================================
    // SUPABASE
    // ======================================

    const { supabase } = require("../supabase");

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

        entry_eth_amount: null,

        entry_usd_amount: tradeAmountUsd,

        token_amount: actualTokenAmount,

        entry_market_cap: entryMarketCap ?? null,

        entry_price: actualTokenPriceUsd,

        tx_hash: transactionSignature,

        status: "OPEN",

        closed_at: null,

        exit_tx_hash: null,

        exit_price: null,

        pnl_usd: null,

        pnl_percent: null,

        stop_loss: false,

        take_profit_50: false,

        take_profit_2x: false,
      })
      .select()
      .single();

    if (error) {
      throw new Error(`Solana real position kayıt hatası: ${error.message}`);
    }

    console.log("💾 Solana real position kaydedildi.");

    console.log("Position ID:", data.id);

    console.log("Actual token amount:", actualTokenAmount);

    console.log(
      "Actual token price:",
      actualTokenPriceUsd ? `$${actualTokenPriceUsd}` : "N/A",
    );

    // ======================================
    // TELEGRAM REAL BUY
    // ======================================

    const telegramMessage = `
<b>🟣 WHIZPER REAL BUY</b>

<b>Token:</b> ${tokenSymbol || "UNKNOWN"}
<b>Chain:</b> SOLANA
<b>Score:</b> ${score ?? "N/A"}/100

<b>💰 BUY</b>
Amount: $${tradeAmountUsd.toFixed(2)}
Token Amount: ${actualTokenAmount}
Entry Price: ${actualTokenPriceUsd ? `$${actualTokenPriceUsd}` : "N/A"}
Entry MCAP: ${
      entryMarketCap
        ? `$${Number(entryMarketCap).toLocaleString("en-US")}`
        : "N/A"
    }

<b>📄 Transaction</b>
<a href="https://solscan.io/tx/${transactionSignature}">View Transaction</a>

<b>Position ID:</b> ${data.id}
`;

    try {
      await sendTelegramMessage(telegramMessage);

      console.log("📱 Telegram REAL BUY mesajı gönderildi.");
    } catch (telegramError) {
      console.error(
        "⚠️ Telegram REAL BUY mesajı gönderilemedi:",
        telegramError.message,
      );
    }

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

      solAmount,
      solPriceUsd,

      expectedTokenAmount: quality.expectedTokenAmount,

      actualTokenAmount,

      tokenPriceUsd: actualTokenPriceUsd,

      expectedOutputUsd: quality.expectedOutputUsd,

      expectedLossPercent: quality.expectedLossPercent,

      transactionHash: transactionSignature,

      buyRequestedAt: buyRequestedAt.toISOString(),

      buyConfirmedAt: buyConfirmedAt.toISOString(),

      signalToBuySeconds,

      signalToBuyConfirmedSeconds,
    };
  } catch (error) {
    await logTrade({
      level: "ERROR",
      stage: "BUY_FAILED",
      chainId,
      tokenAddress,
      tokenSymbol,
      message: error.message,
      details: {
        signalId,
        score,
      },
    });
    console.log("");
    console.log("❌ SOLANA REAL BUY BAŞARISIZ");

    console.log("Token:", tokenSymbol || tokenAddress);

    console.log("Hata:", error.message);

    throw error;
  } finally {
    activeBuys.delete(tradeKey);
  }
}

// ==========================================
// EXPORTS
// ==========================================

module.exports = {
  executeSolanaBuy,
  getSolanaBuyOrder,
};
