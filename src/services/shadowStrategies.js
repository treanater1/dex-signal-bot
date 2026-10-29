const { supabase } = require("./supabase");
const { getTokenPairsBatch, selectBestPair } = require("../api/dexscreener");
const {
  JEV_EXIT_MIN_INTERVAL_MS,
  getJevExitDecision,
  isJevShadowAvailable,
} = require("./jevExitManager");

const BATCH_SIZE = 30;
const STRATEGY_WINDOW_MS = 24 * 60 * 60 * 1000;
const STOP_LOSS_PERCENT = -60;
const BASELINE_A_TAKE_PROFIT_PERCENT = 100;
const MIN_SELLABLE_LIQUIDITY_USD = Math.max(
  0,
  Number(process.env.PAPER_MIN_SELLABLE_LIQUIDITY_USD || 5_000),
);
const MISSING_PAIR_CLOSE_AFTER_CHECKS = 3;
const missingPairChecks = new Map();

function number(value, fallback = 0) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function percentChange(entryMarketCap, currentMarketCap) {
  return ((currentMarketCap - entryMarketCap) / entryMarketCap) * 100;
}

function valueAtMarketCap({ entryUsd, entryMarketCap, currentMarketCap, remainingPercent }) {
  return entryUsd * (currentMarketCap / entryMarketCap) * (remainingPercent / 100);
}

function isDue(lastDecisionAt) {
  const last = lastDecisionAt ? new Date(lastDecisionAt).getTime() : 0;
  return !Number.isFinite(last) || Date.now() - last >= JEV_EXIT_MIN_INTERVAL_MS;
}

function exitFields(prefix, reason, marketCap, changePercent, now) {
  return {
    [`${prefix}_remaining_percent`]: 0,
    [`${prefix}_exit_reason`]: reason,
    [`${prefix}_closed_at`]: now,
    [`${prefix}_exit_market_cap`]: marketCap,
    [`${prefix}_exit_change_percent`]: changePercent,
  };
}

async function startShadowEvaluation(position) {
  const openedAt = position.opened_at || new Date().toISOString();
  const expiresAt = new Date(new Date(openedAt).getTime() + STRATEGY_WINDOW_MS).toISOString();
  const { error } = await supabase
    .from("paper_strategy_evaluations")
    .upsert({
      position_id: position.id,
      chain_id: position.chain_id,
      token_address: position.token_address,
      token_symbol: position.token_symbol || null,
      entry_market_cap: position.entry_market_cap,
      entry_usd_amount: position.entry_usd_amount,
      opened_at: openedAt,
      expires_at: expiresAt,
      latest_market_cap: position.entry_market_cap,
      max_market_cap: position.entry_market_cap,
    }, { onConflict: "position_id", ignoreDuplicates: true });

  if (error) throw new Error(`Shadow evaluation create error: ${error.message}`);
}

async function getOpenEvaluations() {
  const { data, error } = await supabase
    .from("paper_strategy_evaluations")
    .select("*")
    .eq("status", "OPEN");
  if (error) throw new Error(`Shadow evaluation query error: ${error.message}`);
  return data || [];
}

// Migration çalıştırıldıktan sonra açık olan eski paper pozisyonları da
// karşılaştırmaya otomatik katılır; yalnızca yeni sinyallere bağımlı kalmaz.
async function ensureOpenPositionsHaveEvaluation() {
  const { data, error } = await supabase
    .from("paper_positions")
    .select("id, chain_id, token_address, token_symbol, entry_market_cap, entry_usd_amount, opened_at")
    .eq("status", "OPEN");
  if (error) throw new Error(`Open paper position query error: ${error.message}`);
  for (const position of data || []) {
    await startShadowEvaluation(position);
  }
}

function applyBaselineA(evaluation, currentMarketCap, changePercent, now) {
  const remaining = number(evaluation.baseline_a_remaining_percent, 100);
  const realized = number(evaluation.baseline_a_realized_usd);
  if (remaining <= 0) return {};
  const entryUsd = number(evaluation.entry_usd_amount);
  const entryMarketCap = number(evaluation.entry_market_cap);
  if (changePercent <= STOP_LOSS_PERCENT || changePercent >= BASELINE_A_TAKE_PROFIT_PERCENT) {
    const sale = valueAtMarketCap({ entryUsd, entryMarketCap, currentMarketCap, remainingPercent: remaining });
    return {
      baseline_a_realized_usd: realized + sale,
      ...exitFields(
        "baseline_a",
        changePercent <= STOP_LOSS_PERCENT ? "STOP_LOSS_60" : "TAKE_PROFIT_2X",
        currentMarketCap,
        changePercent,
        now,
      ),
    };
  }
  return {};
}

function applyBaselineB(evaluation, currentMarketCap, changePercent, now) {
  const entryUsd = number(evaluation.entry_usd_amount);
  const entryMarketCap = number(evaluation.entry_market_cap);
  let remaining = number(evaluation.baseline_b_remaining_percent, 100);
  let realized = number(evaluation.baseline_b_realized_usd);
  const updates = {};

  const sell = (percentOfRemaining) => {
    const sale = valueAtMarketCap({ entryUsd, entryMarketCap, currentMarketCap, remainingPercent: remaining })
      * (percentOfRemaining / 100);
    realized += sale;
    remaining *= 1 - percentOfRemaining / 100;
  };

  if (remaining <= 0) return updates;
  if (changePercent <= STOP_LOSS_PERCENT) {
    sell(100);
    return {
      baseline_b_realized_usd: realized,
      ...exitFields("baseline_b", "STOP_LOSS_60", currentMarketCap, changePercent, now),
    };
  }

  // B: 2x'te ilk %50, 3x'te ilk pozisyonun %25'i, 4x'te kalan %25'i satılır.
  if (changePercent >= 100 && !evaluation.baseline_b_sold_2x) {
    sell(50);
    updates.baseline_b_sold_2x = true;
  }
  if (changePercent >= 200 && !evaluation.baseline_b_sold_3x) {
    sell(50); // Kalan %50'nin yarısı = ilk pozisyonun %25'i.
    updates.baseline_b_sold_3x = true;
  }
  if (changePercent >= 300 && !evaluation.baseline_b_sold_4x) {
    sell(100);
    updates.baseline_b_sold_4x = true;
  }

  updates.baseline_b_realized_usd = realized;
  updates.baseline_b_remaining_percent = remaining < 0.0001 ? 0 : remaining;
  if (remaining < 0.0001) {
    Object.assign(updates, exitFields("baseline_b", "TAKE_PROFIT_4X", currentMarketCap, changePercent, now));
  }
  return updates;
}

function applyJevAction(evaluation, action, currentMarketCap, changePercent, now) {
  const actionPercent = { SELL_25: 25, SELL_50: 50, SELL_80: 80, SELL_ALL: 100 };
  const sellPercent = actionPercent[action] || 0;
  if (!sellPercent) return { jev_last_action: action };

  const remaining = number(evaluation.jev_remaining_percent, 100);
  if (remaining <= 0) return {};
  const sale = valueAtMarketCap({
    entryUsd: number(evaluation.entry_usd_amount),
    entryMarketCap: number(evaluation.entry_market_cap),
    currentMarketCap,
    remainingPercent: remaining,
  }) * (sellPercent / 100);
  const remainingAfter = remaining * (1 - sellPercent / 100);
  const realized = number(evaluation.jev_realized_usd) + sale;
  const updates = {
    jev_last_action: action,
    jev_realized_usd: realized,
    jev_remaining_percent: remainingAfter < 0.0001 ? 0 : remainingAfter,
    jev_initial_capital_recovered: realized >= number(evaluation.entry_usd_amount),
  };
  if (remainingAfter < 0.0001) {
    Object.assign(updates, exitFields("jev", "JEV_SELL_ALL", currentMarketCap, changePercent, now));
  }
  return updates;
}

async function saveJevDecision(evaluation, decision, currentMarketCap, changePercent, now) {
  const { error } = await supabase.from("paper_strategy_decisions").insert({
    evaluation_id: evaluation.id,
    decided_at: now,
    action: decision.action || "HOLD",
    confidence: decision.confidence ?? null,
    skipped_reason: decision.skipped ? decision.reason || "UNKNOWN" : null,
    current_market_cap: currentMarketCap,
    current_change_percent: changePercent,
    state: decision.state || null,
    probabilities: decision.probabilities || null,
    model: decision.model || null,
  });
  if (error) throw new Error(`Jev shadow decision save error: ${error.message}`);
}

async function getRecentJevSnapshots(evaluationId) {
  const { data, error } = await supabase
    .from("paper_strategy_decisions")
    .select("decided_at,state")
    .eq("evaluation_id", evaluationId)
    .order("decided_at", { ascending: false })
    .limit(20);
  if (error) throw new Error(`Jev shadow trend query error: ${error.message}`);
  return data || [];
}

// Jev runner stratejisinde 2x'te token yüzdesi değil, girişteki dolar
// tutarı geri alınır. Tarama 2x'in üstünde yakalarsa da anapara tam çıkar.
function applyJevInitialRecovery(evaluation, currentMarketCap, changePercent) {
  const entryUsd = number(evaluation.entry_usd_amount);
  const entryMarketCap = number(evaluation.entry_market_cap);
  const remaining = number(evaluation.jev_remaining_percent, 100);
  const realized = number(evaluation.jev_realized_usd);
  const remainingValue = valueAtMarketCap({
    entryUsd,
    entryMarketCap,
    currentMarketCap,
    remainingPercent: remaining,
  });
  const amountToRecover = Math.max(0, entryUsd - realized);
  const sellPercent = remainingValue > 0
    ? Math.min(100, (amountToRecover / remainingValue) * 100)
    : 0;
  const sale = remainingValue * (sellPercent / 100);
  const remainingAfter = remaining * (1 - sellPercent / 100);

  return {
    jev_last_action: "TAKE_INITIAL",
    jev_realized_usd: realized + sale,
    jev_remaining_percent: remainingAfter < 0.0001 ? 0 : remainingAfter,
    jev_initial_capital_recovered: true,
    jev_last_confidence: null,
    jev_last_decision_at: null,
  };
}

function closeAllStrategies(evaluation, currentMarketCap, changePercent, reason, now, updates) {
  const entryUsd = number(evaluation.entry_usd_amount);
  const entryMarketCap = number(evaluation.entry_market_cap);
  for (const prefix of ["baseline_a", "baseline_b", "jev"]) {
    const alreadyClosed = evaluation[`${prefix}_closed_at`] || updates[`${prefix}_closed_at`];
    const remaining = number(updates[`${prefix}_remaining_percent`] ?? evaluation[`${prefix}_remaining_percent`], 100);
    const realized = number(updates[`${prefix}_realized_usd`] ?? evaluation[`${prefix}_realized_usd`]);
    if (!alreadyClosed && remaining > 0) {
      updates[`${prefix}_realized_usd`] = realized + valueAtMarketCap({
        entryUsd, entryMarketCap, currentMarketCap, remainingPercent: remaining,
      });
      Object.assign(updates, exitFields(prefix, reason, currentMarketCap, changePercent, now));
    }
  }
  updates.status = "CLOSED";
  updates.closed_at = now;
  updates.close_market_cap = currentMarketCap;
  updates.close_change_percent = changePercent;
}

async function updateEvaluation(evaluation, pair, currentMarketCap, forcedExitReason = null) {
  const entryMarketCap = number(evaluation.entry_market_cap);
  if (entryMarketCap <= 0) return;
  const now = new Date().toISOString();
  const changePercent = percentChange(entryMarketCap, currentMarketCap);
  const updates = {
    latest_market_cap: currentMarketCap,
    latest_change_percent: changePercent,
    max_market_cap: Math.max(number(evaluation.max_market_cap, entryMarketCap), currentMarketCap),
    max_change_percent: Math.max(number(evaluation.max_change_percent), changePercent),
    last_checked_at: now,
  };

  Object.assign(updates, applyBaselineA(evaluation, currentMarketCap, changePercent, now));
  Object.assign(updates, applyBaselineB(evaluation, currentMarketCap, changePercent, now));

  const expiresAt = new Date(evaluation.expires_at).getTime();
  if (forcedExitReason) {
    closeAllStrategies(evaluation, currentMarketCap, changePercent, forcedExitReason, now, updates);
  } else if (Number.isFinite(expiresAt) && Date.now() >= expiresAt) {
    closeAllStrategies(evaluation, currentMarketCap, changePercent, "TIME_WINDOW_24H", now, updates);
  } else {
    const initialRecovered = Boolean(evaluation.jev_initial_capital_recovered);
    const jevRemaining = number(evaluation.jev_remaining_percent, 100);
    if (jevRemaining > 0 && changePercent <= STOP_LOSS_PERCENT) {
      Object.assign(updates, applyJevAction(evaluation, "SELL_ALL", currentMarketCap, changePercent, now));
      Object.assign(updates, exitFields("jev", "STOP_LOSS_60", currentMarketCap, changePercent, now));
    } else if (jevRemaining > 0 && !initialRecovered && changePercent >= 100) {
      Object.assign(updates, applyJevInitialRecovery(evaluation, currentMarketCap, changePercent));
    } else if (
      jevRemaining > 0 &&
      initialRecovered &&
      isJevShadowAvailable() &&
      isDue(evaluation.jev_last_decision_at)
    ) {
      const recentSnapshots = await getRecentJevSnapshots(evaluation.id);
      const decision = await getJevExitDecision({
        position: {
          ...evaluation,
          initial_capital_recovered: initialRecovered,
          max_market_cap: updates.max_market_cap,
        },
        pair,
        currentMarketCap,
        changePercent,
        recentSnapshots,
      }, { mode: "shadow", enforceMinConfidence: false });
      await saveJevDecision(evaluation, decision, currentMarketCap, changePercent, now);
      Object.assign(updates, {
        jev_last_decision_at: now,
        jev_last_confidence: decision.confidence ?? null,
        jev_last_action: decision.action || "HOLD",
      });
      Object.assign(updates, applyJevAction(evaluation, decision.action, currentMarketCap, changePercent, now));
    }
  }

  const { error } = await supabase
    .from("paper_strategy_evaluations")
    .update(updates)
    .eq("id", evaluation.id);
  if (error) throw new Error(`Shadow evaluation update error: ${error.message}`);
}

async function processShadowStrategyEvaluations() {
  await ensureOpenPositionsHaveEvaluation();
  const evaluations = await getOpenEvaluations();
  if (!evaluations.length) return { processed: 0 };
  const byChain = new Map();
  for (const evaluation of evaluations) {
    if (!byChain.has(evaluation.chain_id)) byChain.set(evaluation.chain_id, []);
    byChain.get(evaluation.chain_id).push(evaluation);
  }

  let processed = 0;
  for (const [chainId, chainEvaluations] of byChain) {
    const pairsByAddress = new Map();
    const addresses = [...new Set(chainEvaluations.map((item) => item.token_address))];
    for (let offset = 0; offset < addresses.length; offset += BATCH_SIZE) {
      const batch = addresses.slice(offset, offset + BATCH_SIZE);
      const pairs = await getTokenPairsBatch(chainId, batch);
      for (const address of batch) {
        const pair = selectBestPair(pairs, chainId, address);
        if (pair) pairsByAddress.set(address, pair);
      }
    }
    for (const evaluation of chainEvaluations) {
      const pair = pairsByAddress.get(evaluation.token_address);
      if (!pair) {
        const misses = (missingPairChecks.get(evaluation.id) || 0) + 1;
        missingPairChecks.set(evaluation.id, misses);
        if (misses >= MISSING_PAIR_CLOSE_AFTER_CHECKS) {
          await updateEvaluation(evaluation, null, 0, "MARKET_DATA_UNAVAILABLE");
          missingPairChecks.delete(evaluation.id);
          processed += 1;
        }
        continue;
      }
      missingPairChecks.delete(evaluation.id);
      const liquidity = Number(pair?.liquidity?.usd);
      if (pair && (!Number.isFinite(liquidity) || liquidity <= MIN_SELLABLE_LIQUIDITY_USD)) {
        await updateEvaluation(evaluation, pair, 0, "LIQUIDITY_WITHDRAWN");
        processed += 1;
        continue;
      }
      const marketCap = number(pair?.marketCap);
      if (marketCap <= 0) continue;
      await updateEvaluation(evaluation, pair, marketCap);
      processed += 1;
    }
  }
  return { processed };
}

module.exports = { startShadowEvaluation, processShadowStrategyEvaluations };
