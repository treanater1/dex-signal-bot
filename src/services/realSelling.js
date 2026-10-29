const { ethers } = require("ethers");

const { wallet, provider } = require("./wallet");

// ==========================================
// CONFIG
// ==========================================

const ZEROEX_API_URL = "https://api.0x.org/swap/allowance-holder/quote";

const ZEROEX_API_KEY = process.env.ZEROEX_API_KEY;

const ROBINHOOD_CHAIN_ID = 4663;

const ROBINHOOD_CHAIN_NAME = "robinhood";

const NATIVE_ETH = "0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE";

const REAL_TRADE_ENABLED =
  String(process.env.REAL_TRADE_ENABLED).toLowerCase() === "true";

// ==========================================
// ERC20 ABI
// ==========================================

const ERC20_ABI = [
  "function decimals() view returns (uint8)",
  "function balanceOf(address owner) view returns (uint256)",
  "function allowance(address owner, address spender) view returns (uint256)",
  "function approve(address spender, uint256 amount) returns (bool)",
];

// ==========================================
// VALIDATION
// ==========================================

function assertRobinhood(chainId) {
  if (chainId !== ROBINHOOD_CHAIN_NAME) {
    throw new Error(
      `Real SELL sadece Robinhood Chain için aktif. Gelen chain: ${chainId}`,
    );
  }
}

function assertTokenAddress(tokenAddress) {
  if (!tokenAddress) {
    throw new Error("tokenAddress gerekli.");
  }

  if (!ethers.isAddress(tokenAddress)) {
    throw new Error(`Geçersiz token adresi: ${tokenAddress}`);
  }
}

function assertSellAmountPercent(percent) {
  const value = Number(percent);

  if (!Number.isFinite(value) || value <= 0 || value > 100) {
    throw new Error(`Geçersiz SELL yüzdesi: ${percent}`);
  }

  return value;
}

// ==========================================
// TOKEN CONTRACT
// ==========================================

function getTokenContract(tokenAddress) {
  return new ethers.Contract(tokenAddress, ERC20_ABI, wallet);
}

// ==========================================
// TOKEN INFO
// ==========================================

async function getTokenInfo(tokenAddress) {
  assertTokenAddress(tokenAddress);

  const contract = getTokenContract(tokenAddress);

  const walletAddress = await wallet.getAddress();

  const [decimals, balance] = await Promise.all([
    contract.decimals(),
    contract.balanceOf(walletAddress),
  ]);

  return {
    decimals: Number(decimals),
    balance,
  };
}

// ==========================================
// 0x SELL QUOTE
// ==========================================

async function getRobinhoodSellQuote({ tokenAddress, sellAmount, taker }) {
  assertTokenAddress(tokenAddress);

  if (!sellAmount) {
    throw new Error("sellAmount gerekli.");
  }

  if (!taker) {
    throw new Error("taker adresi gerekli.");
  }

  if (!ethers.isAddress(taker)) {
    throw new Error(`Geçersiz taker adresi: ${taker}`);
  }

  if (!ZEROEX_API_KEY) {
    throw new Error("ZEROEX_API_KEY bulunamadı.");
  }

  const params = new URLSearchParams({
    chainId: String(ROBINHOOD_CHAIN_ID),

    sellToken: tokenAddress,

    buyToken: NATIVE_ETH,

    sellAmount: sellAmount.toString(),

    taker,
  });

  const response = await fetch(`${ZEROEX_API_URL}?${params.toString()}`, {
    method: "GET",

    headers: {
      "0x-api-key": ZEROEX_API_KEY,

      "0x-version": "v2",

      "Content-Type": "application/json",
    },
  });

  const data = await response.json();

  if (!response.ok) {
    throw new Error(
      `0x SELL API error (${response.status}): ${
        data?.reason || data?.message || JSON.stringify(data)
      }`,
    );
  }

  if (data.liquidityAvailable === false) {
    throw new Error("0x: SELL için likidite bulunamadı.");
  }

  return data;
}

// ==========================================
// QUOTE VALIDATION
// ==========================================

function validateSellQuote(quote, requestedSellAmount) {
  if (!quote) {
    throw new Error("0x SELL quote boş döndü.");
  }

  if (quote.liquidityAvailable === false) {
    throw new Error("0x SELL likiditesi bulunamadı.");
  }

  // ------------------------------
  // BALANCE
  // ------------------------------

  if (quote.issues?.balance) {
    throw new Error(
      `0x SELL balance problemi: ${JSON.stringify(quote.issues.balance)}`,
    );
  }

  // ------------------------------
  // SIMULATION
  // ------------------------------

  if (quote.issues?.simulationIncomplete === true) {
    throw new Error("0x SELL transaction simulation tamamlanamadı.");
  }

  // ------------------------------
  // INVALID SOURCES
  // ------------------------------

  if (
    Array.isArray(quote.issues?.invalidSourcesPassed) &&
    quote.issues.invalidSourcesPassed.length > 0
  ) {
    throw new Error(
      `0x SELL invalid sources: ${JSON.stringify(
        quote.issues.invalidSourcesPassed,
      )}`,
    );
  }

  // ------------------------------
  // ALLOWANCE
  // ------------------------------

  if (quote.issues?.allowance) {
    console.log("");
    console.log("⚠️ SELL için token approval gerekiyor.");

    console.log("Allowance spender:", quote.issues.allowance.spender);

    console.log("Current allowance:", quote.issues.allowance.actual);
  }

  // ------------------------------
  // TRANSACTION
  // ------------------------------

  const tx = quote.transaction;

  if (!tx) {
    throw new Error("0x SELL transaction döndürmedi.");
  }

  if (!tx.to) {
    throw new Error("0x SELL transaction.to bulunamadı.");
  }

  if (!tx.data) {
    throw new Error("0x SELL transaction.data bulunamadı.");
  }

  if (tx.value === undefined || tx.value === null) {
    throw new Error("0x SELL transaction.value bulunamadı.");
  }

  // SELL sırasında native ETH gönderilmemeli.
  const txValue = BigInt(tx.value);

  if (txValue !== 0n) {
    throw new Error(`SELL transaction value 0 olmalı. Gelen: ${tx.value}`);
  }

  if (requestedSellAmount <= 0n) {
    throw new Error("SELL miktarı geçersiz.");
  }

  return tx;
}

// ==========================================
// APPROVAL
// ==========================================

async function ensureTokenAllowance({ tokenAddress, spender, requiredAmount }) {
  assertTokenAddress(tokenAddress);

  if (!spender) {
    throw new Error("Approval spender bulunamadı.");
  }

  if (!ethers.isAddress(spender)) {
    throw new Error(`Geçersiz approval spender: ${spender}`);
  }

  if (requiredAmount <= 0n) {
    throw new Error("Approval amount geçersiz.");
  }

  const walletAddress = await wallet.getAddress();

  const tokenContract = getTokenContract(tokenAddress);

  const currentAllowance = await tokenContract.allowance(
    walletAddress,
    spender,
  );

  console.log("");
  console.log("========== TOKEN ALLOWANCE ==========");

  console.log("Current:", currentAllowance.toString());

  console.log("Required:", requiredAmount.toString());

  console.log("Spender:", spender);

  if (currentAllowance >= requiredAmount) {
    console.log("✅ Mevcut allowance yeterli.");

    return {
      approved: false,
      txHash: null,
      allowance: currentAllowance,
    };
  }

  if (!REAL_TRADE_ENABLED) {
    console.log("");
    console.log("🟡 REAL_TRADE_ENABLED=false");

    console.log("🟡 Approval transaction gönderilmeyecek.");

    return {
      approved: false,
      dryRun: true,
      txHash: null,
      allowance: currentAllowance,
    };
  }

  console.log("");
  console.log("🔐 Token approval gönderiliyor...");

  // Sadece 0x API'nin verdiği
  // AllowanceHolder spender'a approval veriyoruz.
  const approvalTx = await tokenContract.approve(spender, requiredAmount);

  console.log("Approval TX:", approvalTx.hash);

  const receipt = await approvalTx.wait();

  if (!receipt) {
    throw new Error("Approval receipt alınamadı.");
  }

  if (receipt.status !== 1) {
    throw new Error(`Approval başarısız. Status: ${receipt.status}`);
  }

  console.log("✅ Token approval tamamlandı.");

  return {
    approved: true,
    dryRun: false,
    txHash: receipt.hash,
    allowance: requiredAmount,
  };
}

// ==========================================
// EXECUTE SELL
// ==========================================

async function executeRealSell({
  chainId,
  tokenAddress,
  tokenSymbol,
  sellPercent,
  reason,
}) {
  assertRobinhood(chainId);

  assertTokenAddress(tokenAddress);

  const percent = assertSellAmountPercent(sellPercent);

  const walletAddress = await wallet.getAddress();

  console.log("");
  console.log("================================");

  console.log("💸 WHIZPER REAL SELL");

  console.log("================================");

  console.log("Chain:", chainId);

  console.log("Token:", tokenSymbol || "UNKNOWN");

  console.log("Address:", tokenAddress);

  console.log("Wallet:", walletAddress);

  console.log("SELL Percent:", `${percent}%`);

  console.log("Reason:", reason || "N/A");

  // ========================================
  // TOKEN BALANCE
  // ========================================

  const tokenInfo = await getTokenInfo(tokenAddress);

  const tokenBalance = tokenInfo.balance;

  const decimals = tokenInfo.decimals;

  if (tokenBalance <= 0n) {
    throw new Error("Wallet'ta satılacak token bulunamadı.");
  }

  console.log("");
  console.log("Token decimals:", decimals);

  console.log("Token balance raw:", tokenBalance.toString());

  console.log("Token balance:", ethers.formatUnits(tokenBalance, decimals));

  // ========================================
  // SELL AMOUNT
  // ========================================

  const sellAmount =
    (tokenBalance * BigInt(Math.round(percent * 100))) / 10000n;

  if (sellAmount <= 0n) {
    throw new Error("Hesaplanan SELL miktarı 0.");
  }

  console.log("SELL amount raw:", sellAmount.toString());

  console.log("SELL amount:", ethers.formatUnits(sellAmount, decimals));

  // ========================================
  // 0x QUOTE
  // ========================================

  console.log("");
  console.log("⏳ 0x SELL quote alınıyor...");

  let quote = await getRobinhoodSellQuote({
    tokenAddress,
    sellAmount,
    taker: walletAddress,
  });

  // ========================================
  // APPROVAL
  // ========================================

  if (quote.issues?.allowance) {
    const spender = quote.issues.allowance.spender;

    const approvalResult = await ensureTokenAllowance({
      tokenAddress,
      spender,
      requiredAmount: sellAmount,
    });

    // Dry run'da approval gönderilmez.
    if (approvalResult.dryRun) {
      console.log("");
      console.log("🟡 SELL DRY RUN");

      console.log("🟡 Approval gerekli fakat transaction gönderilmedi.");

      return {
        success: false,
        dryRun: true,

        chainId,
        tokenAddress,
        tokenSymbol: tokenSymbol || null,

        sellPercent: percent,

        sellAmount: sellAmount.toString(),

        sellAmountFormatted: ethers.formatUnits(sellAmount, decimals),

        reason: reason || null,

        approvalRequired: true,

        approvalSpender: spender,

        txHash: null,
      };
    }

    // Approval sonrası yeni quote alınmalı.
    console.log("");
    console.log("🔄 Approval sonrası SELL quote yenileniyor...");

    quote = await getRobinhoodSellQuote({
      tokenAddress,
      sellAmount,
      taker: walletAddress,
    });
  }

  // ========================================
  // VALIDATE QUOTE
  // ========================================

  const tx = validateSellQuote(quote, sellAmount);

  // ========================================
  // DRY RUN
  // ========================================

  if (!REAL_TRADE_ENABLED) {
    console.log("");
    console.log("🟡 REAL_TRADE_ENABLED=false");

    console.log("🟡 SELL transaction gönderilmeyecek.");

    console.log("🟡 SELL quote başarılı.");

    return {
      success: false,
      dryRun: true,

      chainId,
      tokenAddress,
      tokenSymbol: tokenSymbol || null,

      sellPercent: percent,

      sellAmount: sellAmount.toString(),

      sellAmountFormatted: ethers.formatUnits(sellAmount, decimals),

      expectedBuyAmount: quote.buyAmount,

      minBuyAmount: quote.minBuyAmount,

      receivedEth: quote.buyAmount,
      receivedEthFormatted: ethers.formatEther(BigInt(quote.buyAmount)),

      reason: reason || null,

      transactionTo: tx.to,

      transactionValue: tx.value,

      txHash: null,
    };
  }

  // ========================================
  // GAS CHECK
  // ========================================

  const walletBalance = await provider.getBalance(walletAddress);

  let gasLimit;

  let gasPrice;

  if (tx.gas) {
    gasLimit = BigInt(tx.gas);
  }

  if (tx.gasPrice) {
    gasPrice = BigInt(tx.gasPrice);
  }

  if (gasLimit !== undefined && gasPrice !== undefined) {
    const estimatedGas = gasLimit * gasPrice;

    console.log("");
    console.log("Estimated gas:", ethers.formatEther(estimatedGas), "ETH");

    if (walletBalance < estimatedGas) {
      throw new Error("Wallet ETH bakiyesi SELL gas için yetersiz.");
    }
  }

  // ========================================
  // REAL SELL TRANSACTION
  // ========================================

  console.log("");
  console.log("🚨 GERÇEK SELL TRANSACTION GÖNDERİLİYOR...");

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

  const sentTransaction = await wallet.sendTransaction(transactionRequest);

  console.log("");
  console.log("📤 SELL transaction gönderildi.");

  console.log("TX Hash:", sentTransaction.hash);

  console.log("⏳ SELL receipt bekleniyor...");

  const receipt = await sentTransaction.wait();

  if (!receipt) {
    throw new Error("SELL transaction receipt alınamadı.");
  }

  if (receipt.status !== 1) {
    throw new Error(`SELL transaction başarısız. Status: ${receipt.status}`);
  }

  // ========================================
  // SUCCESS
  // ========================================

  console.log("");
  console.log("================================");

  console.log("✅ REAL SELL BAŞARILI");

  console.log("================================");

  console.log("Token:", tokenSymbol || "UNKNOWN");

  console.log("Sold:", ethers.formatUnits(sellAmount, decimals));

  console.log("Expected ETH:", quote.buyAmount);

  console.log("TX Hash:", receipt.hash);

  console.log("Block:", receipt.blockNumber);

  return {
    success: true,
    dryRun: false,

    chainId,
    tokenAddress,
    tokenSymbol: tokenSymbol || null,

    sellPercent: percent,

    sellAmount: sellAmount.toString(),

    sellAmountFormatted: ethers.formatUnits(sellAmount, decimals),

    expectedBuyAmount: quote.buyAmount,

    minBuyAmount: quote.minBuyAmount,


    reason: reason || null,

    transactionHash: receipt.hash,

    blockNumber: receipt.blockNumber,

    transactionTo: tx.to,

    transactionValue: tx.value,
  };
}

// ==========================================
// EXPORTS
// ==========================================

module.exports = {
  getTokenInfo,
  getRobinhoodSellQuote,
  executeRealSell,
};
