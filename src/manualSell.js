require("dotenv").config();

const { sellAllOpenPositions } = require("./services/positionTracker");

async function main() {
  await sellAllOpenPositions();
}

main().catch((error) => {
  console.error("❌ MANUAL SELL ERROR:", error);
  process.exit(1);
});

const { executeRealSell } = require("./services/realSelling");

executeRealSell({
  chainId: "robinhood",
  tokenAddress: "OPEN_POZISYONUN_TOKEN_ADRESI",
  tokenSymbol: "TOKEN",
  sellPercent: 100,
  reason: "MANUAL_TEST",
})
  .then((result) => {
    console.log("SELL RESULT:", result);
  })
  .catch((error) => {
    console.error("SELL ERROR:", error);
  });
