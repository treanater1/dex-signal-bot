const { PublicKey, VersionedTransaction } = require("@solana/web3.js");

const { connection, wallet, walletAddress } = require("./solanaWallet");

const { getTokenPairs } = require("../../api/dexscreener");

const { sendTelegramMessage } = require("../telegram");

const REAL_TRADE_ENABLED =
  String(process.env.REAL_TRADE_ENABLED).toLowerCase() === "true";

const JUPITER_API_KEY = process.env.JUPITER_API_KEY;

const JUPITER_API_URL = "https://api.jup.ag/swap/v2";

const SOL_MINT = "So11111111111111111111111111111111111111112";

const activeSells = new Set();

// ==========================================
// JUPITER HEADERS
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
// VALIDATION
// ==========================================

function assertSolana(chainId) {
  if (chainId !== "solana") {
    throw new Error(
      `Solana SELL sadece Solana için aktif. Gelen chain: ${chainId}`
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

function assertSellPercent(percent) {
  const value = Number(percent);

  if (!Number.isFinite(value) || value <= 0 || value > 100) {
    throw new Error(`Sell yüzdesi 0-100 arasında olmalı. Gelen: ${percent}`);
  }

  return value;
}

// ==========================================
// TOKEN INFO
// ==========================================

async function getTokenInfo(tokenAddress) {
  assertTokenAddress(tokenAddress);

  const mint = new PublicKey(tokenAddress);

  const parsedAccounts = await connection.getParsedTokenAccountsByOwner(
    wallet.publicKey,
    {
      mint,
    },
    "confirmed"
  );

  if (!parsedAccounts.value || parsedAccounts.value.length === 0) {
    return {
      tokenAddress,
      decimals: null,
      balanceRaw: 0n,
      balance: 0,
    };
  }

  const account = parsedAccounts.value[0];

  const info = account.account.data.parsed.info;

  const decimals = Number(info.tokenAmount.decimals);

  const balanceRaw = BigInt(info.tokenAmount.amount);

  const balance = Number(info.tokenAmount.uiAmountString || "0");

  return {
    tokenAddress,
    decimals,
    balanceRaw,
    balance,
  };
}

// ==========================================
// SELL AMOUNT
// ==========================================

async function calculateSellAmount({ tokenAddress, sellPercent }) {
  const percent = assertSellPercent(sellPercent);

  const tokenInfo = await getTokenInfo(tokenAddress);

  if (tokenInfo.balanceRaw <= 0n) {
    throw new Error("Satılacak token bakiyesi bulunamadı.");
  }

  const sellAmountRaw =
    (tokenInfo.balanceRaw * BigInt(Math.round(percent * 100))) / 10000n;

  if (sellAmountRaw <= 0n) {
    throw new Error("Hesaplanan SELL miktarı 0.");
  }

  return {
    ...tokenInfo,
    sellPercent: percent,
    sellAmountRaw,
  };
}

// ==========================================
// JUPITER ORDER
// ==========================================

async function getSolanaSellOrder({ tokenAddress, sellAmountRaw }) {
  assertTokenAddress(tokenAddress);

  if (!JUPITER_API_KEY) {
    throw new Error("JUPITER_API_KEY bulunamadı.");
  }

  const params = new URLSearchParams({
    inputMint: tokenAddress,
    outputMint: SOL_MINT,
    amount: sellAmountRaw.toString(),
    taker: walletAddress,
  });

  const response = await fetch(
    `${JUPITER_API_URL}/order?${params.toString()}`,
    {
      method: "GET",
      headers: getJupiterHeaders(),
    }
  );

  const data = await response.json();

  if (!response.ok) {
    throw new Error(
      `Jupiter SELL order error (${response.status}): ${
        data?.error || data?.message || JSON.stringify(data)
      }`
    );
  }

  if (!data?.transaction) {
    throw new Error("Jupiter SELL transaction döndürmedi.");
  }

  if (!data?.outAmount) {
    throw new Error("Jupiter SELL output miktarı döndürmedi.");
  }

  return data;
}

// ==========================================
// SELL QUOTE VALUE
// ==========================================

async function calculateSellQuoteUsd({ order, sellAmountRaw, tokenDecimals }) {
  const outputLamports = BigInt(order.outAmount);

  const outputSol = Number(outputLamports) / 1e9;

  const solPriceResponse = await fetch(
    `https://api.jup.ag/price/v3?ids=${SOL_MINT}`,
    {
      headers: getJupiterHeaders(),
    }
  );

  const solPriceData = await solPriceResponse.json();

  if (!solPriceResponse.ok) {
    throw new Error(
      `SOL fiyatı alınamadı: ${
        solPriceData?.message || JSON.stringify(solPriceData)
      }`
    );
  }

  const solPriceUsd = Number(solPriceData?.[SOL_MINT]?.usdPrice);

  if (!Number.isFinite(solPriceUsd) || solPriceUsd <= 0) {
    throw new Error("Geçerli SOL USD fiyatı alınamadı.");
  }

  const outputUsd = outputSol * solPriceUsd;

  const tokenAmount = Number(sellAmountRaw) / 10 ** tokenDecimals;

  return {
    outputSol,
    solPriceUsd,
    outputUsd,
    tokenAmount,
  };
}

// ==========================================
// EXECUTE SOLANA SELL
// ==========================================

async function executeSolanaSell({
  chainId,
  tokenAddress,
  tokenSymbol,
  sellPercent,
  reason,
}) {
  assertSolana(chainId);

  assertTokenAddress(tokenAddress);

  const percent = assertSellPercent(sellPercent);

  const tradeKey = `${chainId}:${tokenAddress}`;

  if (activeSells.has(tradeKey)) {
    throw new Error(
      `Bu token için zaten SELL işlemi devam ediyor: ${tokenAddress}`
    );
  }

  activeSells.add(tradeKey);

  try {
    console.log("");
    console.log("================================");
    console.log("🔴 WHIZPER SOLANA REAL SELL");
    console.log("================================");

    console.log("Token:", tokenSymbol || "UNKNOWN");

    console.log("Address:", tokenAddress);

    console.log("Sell:", `${percent}%`);

    console.log("Reason:", reason || "N/A");

    // ======================================
    // CURRENT BALANCE
    // ======================================

    const tokenInfo = await getTokenInfo(tokenAddress);

    console.log("Current token balance:", tokenInfo.balance);

    if (tokenInfo.balanceRaw <= 0n) {
      throw new Error("Wallet'ta satılacak token yok.");
    }

    // ======================================
    // SELL AMOUNT
    // ======================================

    const sellAmountRaw =
      (tokenInfo.balanceRaw * BigInt(Math.round(percent * 100))) / 10000n;

    if (sellAmountRaw <= 0n) {
      throw new Error("SELL miktarı 0 oldu.");
    }

    const sellTokenAmount = Number(sellAmountRaw) / 10 ** tokenInfo.decimals;

    console.log("Sell token amount:", sellTokenAmount);

    // ======================================
    // JUPITER ORDER
    // ======================================

    console.log("⏳ Jupiter SELL order alınıyor...");

    const order = await getSolanaSellOrder({
      tokenAddress,
      sellAmountRaw,
    });

    console.log("Jupiter output lamports:", order.outAmount);

    // ======================================
    // SELL VALUE
    // ======================================

    const sellValue = await calculateSellQuoteUsd({
      order,
      sellAmountRaw,
      tokenDecimals: tokenInfo.decimals,
    });

    console.log("");
    console.log("========== SELL QUOTE ==========");

    console.log("Token amount:", sellValue.tokenAmount);

    console.log("Expected SOL:", sellValue.outputSol);

    console.log("SOL price:", `$${sellValue.solPriceUsd}`);

    console.log("Expected USD:", `$${sellValue.outputUsd.toFixed(4)}`);

    // ======================================
    // DRY RUN
    // ======================================

    if (!REAL_TRADE_ENABLED) {
      console.log("");
      console.log("🟡 REAL_TRADE_ENABLED=false");

      console.log("🟡 SOLANA SELL GÖNDERİLMEDİ.");

      return {
        success: false,
        dryRun: true,

        chainId,
        tokenAddress,
        tokenSymbol: tokenSymbol || null,

        sellPercent: percent,

        sellAmount: sellTokenAmount,

        expectedSol: sellValue.outputSol,

        expectedUsd: sellValue.outputUsd,

        reason: reason || null,
      };
    }

    // ======================================
    // DESERIALIZE
    // ======================================

    const transaction = VersionedTransaction.deserialize(
      Buffer.from(order.transaction, "base64")
    );

    // ======================================
    // SIGN
    // ======================================

    transaction.sign([wallet]);

    console.log("✍️ SELL transaction imzalandı.");

    // ======================================
    // EXECUTE
    // ======================================

    const signedTransaction = Buffer.from(transaction.serialize()).toString(
      "base64"
    );

    console.log("📤 Jupiter SELL execute gönderiliyor...");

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
        `Jupiter SELL execute error (${executeResponse.status}): ${
          executeData?.error ||
          executeData?.message ||
          JSON.stringify(executeData)
        }`
      );
    }

    console.log("Execute status:", executeData.status);

    if (executeData.status !== "Success") {
      throw new Error(
        `Solana SELL başarısız: ${
          executeData.error || JSON.stringify(executeData)
        }`
      );
    }

    const transactionSignature = executeData.signature;

    if (!transactionSignature) {
      throw new Error("SELL transaction signature alınamadı.");
    }

    console.log("");
    console.log("================================");

    console.log("✅ SOLANA SELL BAŞARILI");

    // ======================================
    // TELEGRAM REAL SELL
    // ======================================

    const remainingTokenInfo = await getTokenInfo(tokenAddress);
    const telegramMessage = `
<b>🔴 WHIZPER REAL SELL</b>

<b>Token:</b> ${tokenSymbol || "UNKNOWN"}
<b>Chain:</b> SOLANA

<b>💰 SELL</b>
Sell Amount: ${sellTokenAmount}
Sell Percent: ${percent}%
Expected USD: $${sellValue.outputUsd.toFixed(4)}

<b>Reason:</b> ${reason || "N/A"}

<b>📄 Transaction</b>
<a href="https://solscan.io/tx/${transactionSignature}">View Transaction</a>

<b>Remaining Token:</b> ${remainingTokenInfo.balance}
`;

    try {
      await sendTelegramMessage(telegramMessage);

      console.log("📱 Telegram REAL SELL mesajı gönderildi.");
    } catch (telegramError) {
      console.error(
        "⚠️ Telegram REAL SELL mesajı gönderilemedi:",
        telegramError.message
      );
    }

    console.log("Remaining token:", remainingTokenInfo.balance);

    return {
      success: true,
      dryRun: false,

      chainId,
      tokenAddress,
      tokenSymbol: tokenSymbol || null,

      sellPercent: percent,

      sellAmount: sellTokenAmount,

      remainingTokenAmount: remainingTokenInfo.balance,

      expectedSol: sellValue.outputSol,

      expectedUsd: sellValue.outputUsd,

      transactionHash: transactionSignature,

      reason: reason || null,
    };
  } catch (error) {
    console.log("");
    console.log("❌ SOLANA SELL BAŞARISIZ");

    console.log("Token:", tokenSymbol || tokenAddress);

    console.log("Hata:", error.message);

    throw error;
  } finally {
    activeSells.delete(tradeKey);
  }
}

// ==========================================
// EXPORTS
// ==========================================

module.exports = {
  executeSolanaSell,
  getTokenInfo,
};
