const JEV_API_URL = "https://api.typesafe.ai/v1/systemone";

const JEV_EXIT_ENABLED =
  String(process.env.JEV_EXIT_ENABLED ?? "false").toLowerCase() === "true";
const JEV_SHADOW_ENABLED =
  String(process.env.JEV_SHADOW_ENABLED ?? "false").toLowerCase() === "true";
const JEV_EXIT_MODEL = process.env.JEV_EXIT_MODEL || "jev-latest";
const JEV_EXIT_MIN_INTERVAL_MS = Math.max(
  60_000,
  Number(process.env.JEV_EXIT_MIN_INTERVAL_MS || 1 * 60_000)
);
const MIN_CONFIDENCE = Math.min(
  1,
  Math.max(0, Number(process.env.JEV_EXIT_MIN_CONFIDENCE || 0.7))
);

function isJevExitAvailable() {
  return JEV_EXIT_ENABLED && Boolean(process.env.JEV_API_KEY);
}

function isJevShadowAvailable() {
  return JEV_SHADOW_ENABLED && Boolean(process.env.JEV_API_KEY);
}

function toNumber(value, fallback = 0) {
  const number = Number(value);
  return Number.isFinite(number) ? number : fallback;
}

function clamp(value, minimum, maximum) {
  return Math.min(maximum, Math.max(minimum, value));
}

function buildPositionState({
  position,
  pair,
  currentMarketCap,
  changePercent,
  recentSnapshots = [],
}) {
  const entryMarketCap = toNumber(position.entry_market_cap);
  const peakMarketCap = Math.max(
    entryMarketCap,
    toNumber(position.max_market_cap, entryMarketCap),
    currentMarketCap
  );
  const peakChangePercent =
    ((peakMarketCap - entryMarketCap) / entryMarketCap) * 100;
  const drawdownFromPeakPercent =
    peakMarketCap > 0
      ? ((currentMarketCap - peakMarketCap) / peakMarketCap) * 100
      : 0;

  const currentLiquidity = toNumber(pair?.liquidity?.usd);
  const currentVolume5m = toNumber(pair?.volume?.m5);
  const snapshotAt = (minutesAgo) => recentSnapshots.find((snapshot) => {
    const timestamp = new Date(snapshot.decided_at).getTime();
    return Number.isFinite(timestamp) && Date.now() - timestamp >= minutesAgo * 60_000;
  });
  const trendFrom = (snapshot) => {
    const previousMarketCap = toNumber(snapshot?.state?.position?.current_market_cap_usd);
    const previousLiquidity = toNumber(snapshot?.state?.market?.liquidity_usd);
    const previousVolume5m = toNumber(snapshot?.state?.market?.volume_5m_usd);
    return {
      market_cap_change_percent: previousMarketCap > 0
        ? Number((((currentMarketCap - previousMarketCap) / previousMarketCap) * 100).toFixed(2))
        : null,
      liquidity_change_percent: previousLiquidity > 0
        ? Number((((currentLiquidity - previousLiquidity) / previousLiquidity) * 100).toFixed(2))
        : null,
      volume_5m_change_percent: previousVolume5m > 0
        ? Number((((currentVolume5m - previousVolume5m) / previousVolume5m) * 100).toFixed(2))
        : null,
    };
  };

  return {
    mode: "paper_trade_only",
    token: {
      chain: position.chain_id,
      symbol: position.token_symbol || "UNKNOWN",
      address: position.token_address,
    },
    position: {
      entry_market_cap_usd: entryMarketCap,
      current_market_cap_usd: currentMarketCap,
      current_change_percent: Number(changePercent.toFixed(2)),
      current_multiple: Number((1 + changePercent / 100).toFixed(3)),
      initial_capital_recovered: Boolean(position.initial_capital_recovered),
      partial_profit_taking_allowed: Boolean(position.initial_capital_recovered),
      peak_change_percent: Number(peakChangePercent.toFixed(2)),
      drawdown_from_peak_percent: Number(drawdownFromPeakPercent.toFixed(2)),
      entry_usd_amount: toNumber(position.entry_usd_amount),
      elapsed_minutes: Math.max(
        0,
        Math.round(
          (Date.now() - new Date(position.opened_at).getTime()) / 60_000
        )
      ),
    },
    market: {
      liquidity_usd: currentLiquidity,
      volume_5m_usd: currentVolume5m,
      volume_1h_usd: toNumber(pair?.volume?.h1),
      buys_5m: toNumber(pair?.txns?.m5?.buys),
      sells_5m: toNumber(pair?.txns?.m5?.sells),
      price_change_5m_percent: toNumber(pair?.priceChange?.m5),
      price_change_1h_percent: toNumber(pair?.priceChange?.h1),
    },
    trend: {
      minutes_observed: recentSnapshots.length,
      versus_5m_ago: trendFrom(snapshotAt(5)),
      versus_15m_ago: trendFrom(snapshotAt(15)),
    },
  };
}

function normalizeDecision(answer) {
  const action = String(answer?.choice || "").toUpperCase();
  const confidence = clamp(toNumber(answer?.confidence), 0, 1);
  const probabilities = answer?.probabilities || {};
  const allowedActions = new Set([
    "HOLD",
    "SELL_25",
    "SELL_50",
    "SELL_80",
    "SELL_ALL",
  ]);

  if (!allowedActions.has(action)) {
    throw new Error(`Jev geçersiz çıkış aksiyonu döndürdü: ${action || "boş"}`);
  }

  return { action, confidence, probabilities };
}

async function getJevExitDecision(
  input,
  { mode = "exit", enforceMinConfidence = true } = {},
) {
  const available = mode === "shadow"
    ? isJevShadowAvailable()
    : isJevExitAvailable();
  if (!available) {
    return { skipped: true, reason: "JEV_DISABLED" };
  }

  const state = buildPositionState(input);
  const response = await fetch(JEV_API_URL, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${process.env.JEV_API_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model: JEV_EXIT_MODEL,
      state,
      questions: {
        exit_action: {
          type: "choice",
          instructions:
            "Choose exactly one position-management action from the supplied state. This is a shadow evaluation only: do not assume any information not present, and base the recommendation only on the supplied price, liquidity, volume, and transaction metrics.",
          criteria: {
            HOLD: "Momentum, liquidity, and buy pressure are sufficiently intact; do not sell any remaining paper position now.",
            SELL_25:
              "Momentum has weakened enough to realize 25% of the remaining position while retaining substantial upside exposure.",
            SELL_50:
              "Risk or fading momentum warrants selling half of the remaining position while retaining exposure.",
            SELL_80:
              "The data indicates a meaningful loss of momentum or liquidity. Sell 80% of the remaining position while retaining only a small upside runner.",
            SELL_ALL:
              "The supplied state shows enough loss of liquidity or momentum that closing the whole remaining position is more appropriate than holding.",
          },
        },
      },
    }),
  });

  const payload = await response.json().catch(() => null);
  if (!response.ok) {
    throw new Error(
      `Jev API error: ${
        payload?.detail || payload?.message || response.statusText
      }`
    );
  }

  const decision = normalizeDecision(payload?.answers?.exit_action);
  if (enforceMinConfidence && decision.confidence < MIN_CONFIDENCE) {
    return {
      skipped: true,
      reason: "LOW_CONFIDENCE",
      ...decision,
      state,
    };
  }

  return { ...decision, state, model: payload?.model || JEV_EXIT_MODEL };
}

function isJevDecisionDue(position) {
  if (!isJevExitAvailable()) return false;
  const lastDecisionAt = position.jev_last_decision_at
    ? new Date(position.jev_last_decision_at).getTime()
    : 0;
  return (
    !Number.isFinite(lastDecisionAt) ||
    Date.now() - lastDecisionAt >= JEV_EXIT_MIN_INTERVAL_MS
  );
}

module.exports = {
  JEV_EXIT_ENABLED,
  JEV_SHADOW_ENABLED,
  JEV_EXIT_MIN_INTERVAL_MS,
  isJevExitAvailable,
  isJevShadowAvailable,
  isJevDecisionDue,
  getJevExitDecision,
};
