const { supabase } = require("./supabase");
const { getTokenPairsBatch, selectBestPair } = require("../api/dexscreener");

const BATCH_SIZE = 30;
const MIN_SELLABLE_LIQUIDITY_USD = Math.max(
  0,
  Number(process.env.PAPER_MIN_SELLABLE_LIQUIDITY_USD || 5_000),
);
const MAX_INACTIVE_MINUTES = Math.max(
  1,
  Number(process.env.PAPER_MAX_INACTIVE_MINUTES || 120),
);
const MIN_ACTIVITY_TRADES_5M = Math.max(
  0,
  Number(process.env.PAPER_MIN_ACTIVITY_TRADES_5M || 3),
);
const MIN_MARKET_MOVE_PERCENT = Math.max(
  0,
  Number(process.env.PAPER_MIN_MARKET_MOVE_PERCENT || 2),
);
const MISSING_PAIR_CLOSE_AFTER_CHECKS = 3;
const LADDER_PROFIT_PROTECTION_PERCENT = Math.max(
  0,
  Number(process.env.PAPER_LADDER_PROFIT_PROTECTION_PERCENT || 10),
);
const missingPairChecks = new Map();

function number(value, fallback = 0) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function inRange(value, minimum, maximum) {
  if (minimum == null && maximum == null) return true;
  const current = number(value, NaN);
  if (!Number.isFinite(current)) return false;
  return (minimum == null || current >= number(minimum))
    && (maximum == null || current <= number(maximum));
}

function matchesUserStrategy(strategy, signal) {
  const filters = strategy.filters && typeof strategy.filters === "object"
    ? strategy.filters
    : {};
  if (strategy.chain_id && strategy.chain_id !== signal.chain_id) return false;
  if (filters.minWhizperScore != null && number(signal.score) < number(filters.minWhizperScore)) return false;
  if (filters.minAdaptiveScore != null && number(signal.adaptive_score, -1) < number(filters.minAdaptiveScore)) return false;
  if (!inRange(signal.market_cap, filters.marketCapMin, filters.marketCapMax)) return false;
  if (!inRange(signal.liquidity_usd, filters.liquidityMin, filters.liquidityMax)) return false;
  if (!inRange(signal.volume_5m, filters.volume5mMin, filters.volume5mMax)) return false;
  if (!inRange(signal.volume_1h, filters.volume1hMin, filters.volume1hMax)) return false;
  if (filters.pairAgeMaxMinutes != null && number(signal.pair_age_at_payment_minutes, Infinity) > number(filters.pairAgeMaxMinutes)) return false;
  if (filters.paymentDetectionMaxMinutes != null && number(signal.payment_to_detection_minutes, Infinity) > number(filters.paymentDetectionMaxMinutes)) return false;
  if (filters.buys5mMin != null && number(signal.buys_5m) < number(filters.buys5mMin)) return false;
  if (filters.sells5mMax != null && number(signal.sells_5m) > number(filters.sells5mMax)) return false;
  return true;
}

async function openUserPaperPositionsForSignal(signal) {
  const { data: strategies, error } = await supabase
    .from("user_strategies")
    .select("id,user_id,chain_id,filters,paper_trade_amount_usd,exit_strategy,stop_loss_percent")
    .eq("is_active", true)
    .or(`chain_id.is.null,chain_id.eq.${signal.chain_id}`);
  if (error) throw new Error(`User strategy query error: ${error.message}`);

  const matching = (strategies || []).filter((strategy) => matchesUserStrategy(strategy, signal));
  if (!matching.length) return { opened: 0, matched: 0 };

  const rows = matching.map((strategy) => ({
    strategy_id: strategy.id,
    user_id: strategy.user_id,
    signal_id: signal.id,
    chain_id: signal.chain_id,
    token_address: signal.token_address,
    token_symbol: signal.token_symbol || null,
    entry_market_cap: signal.market_cap,
    entry_usd_amount: strategy.paper_trade_amount_usd,
    current_market_cap: signal.market_cap,
    max_market_cap: signal.market_cap,
    exit_strategy: strategy.exit_strategy,
    stop_loss_percent: strategy.stop_loss_percent,
  }));
  const { data, error: insertError } = await supabase
    .from("user_paper_positions")
    .upsert(rows, { onConflict: "strategy_id,signal_id", ignoreDuplicates: true })
    .select("id,strategy_id,user_id,chain_id,token_address,token_symbol,entry_market_cap,entry_usd_amount");
  if (insertError) throw new Error(`User paper position create error: ${insertError.message}`);
  if (data?.length) {
    const { error: eventError } = await supabase.from("user_paper_trade_events").insert(
      data.map((position) => ({
        position_id: position.id,
        strategy_id: position.strategy_id,
        user_id: position.user_id,
        event_type: "BUY",
        action_reason: "STRATEGY_SIGNAL_MATCH",
        token_symbol: position.token_symbol,
        chain_id: position.chain_id,
        token_address: position.token_address,
        market_cap: position.entry_market_cap,
        change_percent: 0,
        amount_usd: position.entry_usd_amount,
        remaining_percent: 100,
        realized_pnl_usd: 0,
      })),
    );
    if (eventError) throw new Error(`User paper buy event create error: ${eventError.message}`);
  }
  return { opened: data?.length || 0, matched: matching.length };
}

function positionValue(position, currentMarketCap) {
  return number(position.entry_usd_amount) * (currentMarketCap / number(position.entry_market_cap))
    * (number(position.remaining_percent, 100) / 100);
}

async function sellPosition(position, currentMarketCap, changePercent, sellPercent, reason, extras = {}) {
  const remaining = number(position.remaining_percent, 100);
  const sold = positionValue(position, currentMarketCap) * (sellPercent / 100);
  const remainingAfter = remaining * (1 - sellPercent / 100);
  const realized = number(position.realized_sell_usd) + sold;
  const entryUsd = number(position.entry_usd_amount);
  const closed = remainingAfter < 0.0001;
  const remainingValue = closed ? 0 : entryUsd * (currentMarketCap / number(position.entry_market_cap)) * (remainingAfter / 100);
  const updates = {
    current_market_cap: currentMarketCap,
    current_change_percent: changePercent,
    max_market_cap: Math.max(number(position.max_market_cap), currentMarketCap),
    max_change_percent: Math.max(number(position.max_change_percent), changePercent),
    remaining_percent: closed ? 0 : remainingAfter,
    realized_sell_usd: realized,
    pnl_usd: realized + remainingValue - entryUsd,
    pnl_percent: ((realized + remainingValue - entryUsd) / entryUsd) * 100,
    last_market_activity_at: new Date().toISOString(),
    ...extras,
    ...(closed ? {
      status: "CLOSED",
      exit_reason: reason,
      exit_market_cap: currentMarketCap,
      exit_change_percent: changePercent,
      exit_usd_amount: realized,
      closed_at: new Date().toISOString(),
    } : {}),
  };
  const { error } = await supabase.from("user_paper_positions").update(updates).eq("id", position.id);
  if (error) throw new Error(`User paper position update error: ${error.message}`);
  const { error: eventError } = await supabase.from("user_paper_trade_events").insert({
    position_id: position.id,
    strategy_id: position.strategy_id,
    user_id: position.user_id,
    event_type: "SELL",
    action_reason: reason,
    token_symbol: position.token_symbol,
    chain_id: position.chain_id,
    token_address: position.token_address,
    market_cap: currentMarketCap,
    change_percent: changePercent,
    amount_usd: sold,
    remaining_percent: closed ? 0 : remainingAfter,
    realized_pnl_usd: realized - entryUsd,
  });
  if (eventError) throw new Error(`User paper sell event create error: ${eventError.message}`);
  return { ...position, ...updates };
}

function marketActivityAt(position, pair, currentMarketCap) {
  const previousMarketCap = number(position.current_market_cap);
  const marketMovePercent = previousMarketCap > 0
    ? Math.abs(((currentMarketCap - previousMarketCap) / previousMarketCap) * 100)
    : 0;
  const fiveMinuteTrades = number(pair?.txns?.m5?.buys) + number(pair?.txns?.m5?.sells);
  const active = marketMovePercent >= MIN_MARKET_MOVE_PERCENT
    || fiveMinuteTrades >= MIN_ACTIVITY_TRADES_5M;
  return active
    ? new Date().toISOString()
    : position.last_market_activity_at || position.opened_at || new Date().toISOString();
}

function inactiveTooLong(lastActivityAt) {
  const timestamp = new Date(lastActivityAt).getTime();
  return Number.isFinite(timestamp)
    && Date.now() - timestamp >= MAX_INACTIVE_MINUTES * 60_000;
}

async function updateUserPaperPosition(position, pair, currentMarketCap) {
  const entryMarketCap = number(position.entry_market_cap);
  if (entryMarketCap <= 0) return;
  const changePercent = ((currentMarketCap - entryMarketCap) / entryMarketCap) * 100;
  const lastMarketActivityAt = marketActivityAt(position, pair, currentMarketCap);
  if (inactiveTooLong(lastMarketActivityAt)) {
    await sellPosition(position, currentMarketCap, changePercent, 100, "MARKET_STAGNANT");
    return;
  }
  // İlk 2x satışı sonrasında fiyat girişin +%10 seviyesine geri inerse,
  // kalan tokenleri kapatıp elde edilen kârı koruruz.
  if (
    position.exit_strategy === "LADDER_B"
    && position.ladder_sold_2x
    && changePercent <= LADDER_PROFIT_PROTECTION_PERCENT
  ) {
    await sellPosition(position, currentMarketCap, changePercent, 100, "LADDER_PROFIT_PROTECTION_10");
    return;
  }
  if (changePercent <= number(position.stop_loss_percent, -60)) {
    await sellPosition(position, currentMarketCap, changePercent, 100, "USER_STOP_LOSS");
    return;
  }
  if (position.exit_strategy === "LADDER_B") {
    let current = position;
    if (changePercent >= 100 && !current.ladder_sold_2x) current = await sellPosition(current, currentMarketCap, changePercent, 50, "LADDER_2X_SELL_50", { ladder_sold_2x: true });
    if (changePercent >= 200 && !current.ladder_sold_3x) current = await sellPosition(current, currentMarketCap, changePercent, 50, "LADDER_3X_SELL_25", { ladder_sold_3x: true });
    if (changePercent >= 300 && !current.ladder_sold_4x) await sellPosition(current, currentMarketCap, changePercent, 100, "LADDER_4X_SELL_REMAINING", { ladder_sold_4x: true });
    if (changePercent >= 100) return;
  } else if (changePercent >= 100) {
    await sellPosition(position, currentMarketCap, changePercent, 100, "TAKE_PROFIT_2X");
    return;
  }
  const entryUsd = number(position.entry_usd_amount);
  const realized = number(position.realized_sell_usd);
  const value = positionValue(position, currentMarketCap);
  const { error } = await supabase.from("user_paper_positions").update({
    current_market_cap: currentMarketCap,
    current_change_percent: changePercent,
    max_market_cap: Math.max(number(position.max_market_cap), currentMarketCap),
    max_change_percent: Math.max(number(position.max_change_percent), changePercent),
    pnl_usd: realized + value - entryUsd,
    pnl_percent: ((realized + value - entryUsd) / entryUsd) * 100,
    last_market_activity_at: lastMarketActivityAt,
  }).eq("id", position.id);
  if (error) throw new Error(`User paper position market update error: ${error.message}`);
}

async function processUserPaperPositions() {
  const { data: positions, error } = await supabase
    .from("user_paper_positions")
    .select("*")
    .eq("status", "OPEN");
  if (error) throw new Error(`User paper positions query error: ${error.message}`);
  const byChain = new Map();
  for (const position of positions || []) {
    if (!byChain.has(position.chain_id)) byChain.set(position.chain_id, []);
    byChain.get(position.chain_id).push(position);
  }
  let processed = 0;
  for (const [chainId, chainPositions] of byChain) {
    const addresses = [...new Set(chainPositions.map((position) => position.token_address))];
    const pairsByAddress = new Map();
    for (let index = 0; index < addresses.length; index += BATCH_SIZE) {
      const batch = addresses.slice(index, index + BATCH_SIZE);
      const pairs = await getTokenPairsBatch(chainId, batch);
      for (const address of batch) {
        const pair = selectBestPair(pairs, chainId, address);
        if (pair) pairsByAddress.set(address, pair);
      }
    }
    for (const position of chainPositions) {
      const pair = pairsByAddress.get(position.token_address);
      if (!pair) {
        const misses = (missingPairChecks.get(position.id) || 0) + 1;
        missingPairChecks.set(position.id, misses);
        if (misses >= MISSING_PAIR_CLOSE_AFTER_CHECKS) {
          await sellPosition(position, 0, -100, 100, "MARKET_DATA_UNAVAILABLE");
          missingPairChecks.delete(position.id);
        }
        continue;
      }
      missingPairChecks.delete(position.id);
      const liquidity = Number(pair?.liquidity?.usd);
      if (pair && (!Number.isFinite(liquidity) || liquidity <= MIN_SELLABLE_LIQUIDITY_USD)) {
        await sellPosition(position, 0, -100, 100, "LIQUIDITY_WITHDRAWN");
        processed += 1;
        continue;
      }
      const marketCap = number(pair?.marketCap);
      if (marketCap <= 0) continue;
      await updateUserPaperPosition(position, pair, marketCap);
      processed += 1;
    }
  }
  return { processed };
}

module.exports = { openUserPaperPositionsForSignal, processUserPaperPositions, matchesUserStrategy };
