const { getWalletInfo } = require("./services/wallet");

async function main() {
  const info = await getWalletInfo();

  console.log("================================");
  console.log("ROBINHOOD CHAIN WALLET");
  console.log("================================");
  console.log("Address:", info.address);
  console.log("ETH Balance:", info.balanceEth);
  console.log("================================");
}

main().catch((error) => {
  console.error("❌ Wallet test hatası:", error.message);
});