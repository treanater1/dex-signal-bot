const { wallet } = require("./services/wallet");

const { getRobinhoodQuote } = require("./services/swap/robinhoodSwap");

async function main() {
  const walletAddress = await wallet.getAddress();

  const tokenAddress = "0x88ad8DdF1E3898412146a534538d418c6F8A9062";

  // SADECE QUOTE TESTİ
  // Gerçek işlem gönderilmiyor.
  // Yaklaşık küçük bir ETH miktarı.
  const sellAmountEth = "0.0005";

  console.log("================================");
  console.log("WHIZPER 0x QUOTE TEST");
  console.log("================================");

  console.log("Wallet:", walletAddress);
  console.log("Chain ID:", 4663);
  console.log("Sell ETH:", sellAmountEth);
  console.log("Token:", tokenAddress);

  const quote = await getRobinhoodQuote({
    buyToken: tokenAddress,
    sellAmountEth,
    taker: walletAddress,
  });

  console.log("");
  console.log("========== 0x QUOTE ==========");

  console.log("Liquidity:", quote.liquidityAvailable);

  console.log("Buy amount:", quote.buyAmount);

  console.log("Min buy amount:", quote.minBuyAmount);

  console.log("Issues:", JSON.stringify(quote.issues, null, 2));

  console.log("Gas:", quote.transaction?.gas);

  console.log("Gas price:", quote.transaction?.gasPrice);

  console.log("Transaction to:", quote.transaction?.to);

  console.log("Transaction value:", quote.transaction?.value);

  console.log("");
  console.log("================================");
  console.log("⚠️ TRANSACTION GÖNDERİLMEDİ");
  console.log("================================");
}

main().catch((error) => {
  console.error("");
  console.error("❌ QUOTE TEST HATASI");
  console.error(error.message);
  process.exit(1);
});
