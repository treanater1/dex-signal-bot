const { supabase } = require("./supabase");

const TRADE_LOG_RETENTION_MS = 2 * 24 * 60 * 60 * 1000;

async function logTrade({
  level = "INFO",
  stage,
  chainId = null,
  tokenAddress = null,
  tokenSymbol = null,
  message,
  details = {},
}) {
  try {
    const { error } = await supabase
      .from("trade_logs")
      .insert({
        level,
        stage,
        chain_id: chainId,
        token_address: tokenAddress,
        token_symbol: tokenSymbol,
        message,
        details,
      });

    if (error) {
      console.error("❌ Trade log DB error:", error.message);
    }
  } catch (error) {
    console.error("❌ Trade logger error:", error.message);
  }
}

async function deleteExpiredTradeLogs() {
  const cutoff = new Date(Date.now() - TRADE_LOG_RETENTION_MS).toISOString();

  const { error } = await supabase
    .from("trade_logs")
    .delete()
    .lt("created_at", cutoff);

  if (error) {
    throw new Error(`Trade log cleanup error: ${error.message}`);
  }
}

module.exports = {
  logTrade,
  deleteExpiredTradeLogs,
};
