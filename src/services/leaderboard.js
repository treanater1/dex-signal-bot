const fs = require("fs/promises");
const path = require("path");
const { supabase } = require("./supabase");
const { isEligibleForPerformanceAnalysis } = require("./signalDataQuality");
const {
  sendTelegramMessage,
  editTelegramMessage,
  getTelegramUpdates,
  answerTelegramCallbackQuery,
} = require("./telegram");

const PAGE_SIZE = 1000;
const STATE_PATH = path.join(process.cwd(), "runtime", "leaderboard-state.json");
const PERIODS = {
  "24h": { label: "24H", hours: 24 },
  "7d": { label: "7D", hours: 24 * 7 },
  "14d": { label: "14D", hours: 24 * 14 },
  "30d": { label: "30D", hours: 24 * 30 },
};

function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  if (!sorted.length) return null;
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

function multipleOf(signal) {
  const change = Number(signal.max_change_percent);
  if (Number.isFinite(change)) return Math.max(1, 1 + change / 100);
  const entry = Number(signal.market_cap);
  const peak = Number(signal.max_market_cap);
  return Number.isFinite(entry) && entry > 0 && Number.isFinite(peak)
    ? Math.max(1, peak / entry)
    : 1;
}

function keyboard(activePeriod) {
  return {
    inline_keyboard: [Object.entries(PERIODS).map(([period, config]) => ({
      text: period === activePeriod ? `• ${config.label} •` : config.label,
      callback_data: `whizper_lb:${period}`,
    }))],
  };
}

async function fetchSignals(since) {
  const signals = [];
  for (let from = 0; ; from += PAGE_SIZE) {
    const { data, error } = await supabase
      .from("signals")
      .select("id, chain_id, token_address, token_symbol, detected_at, market_cap, liquidity_usd, volume_5m, volume_1h, buys_5m, sells_5m, pair_age_at_payment_minutes, payment_to_detection_minutes, max_market_cap, max_change_percent")
      .gte("detected_at", since)
      .order("detected_at", { ascending: false })
      .range(from, from + PAGE_SIZE - 1);
    if (error) throw new Error(`Leaderboard signals query error: ${error.message}`);
    signals.push(...(data || []));
    if (!data || data.length < PAGE_SIZE) return signals;
  }
}

async function buildLeaderboard(period = "24h") {
  const config = PERIODS[period] || PERIODS["24h"];
  const since = new Date(Date.now() - config.hours * 3600000).toISOString();
  const rawSignals = await fetchSignals(since);
  const signals = rawSignals.filter(isEligibleForPerformanceAnalysis);
  const ranked = signals
    .map((signal) => ({ ...signal, multiple: multipleOf(signal) }))
    .sort((a, b) => b.multiple - a.multiple);

  const seen = new Set();
  const top = ranked.filter((signal) => {
    const key = `${signal.chain_id}:${String(signal.token_address).toLowerCase()}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  }).slice(0, 10);
  const multiples = ranked.map((signal) => signal.multiple);
  const percentage = (minimum) => multiples.length
    ? (multiples.filter((value) => value >= minimum).length / multiples.length) * 100
    : 0;
  const medals = ["🥇", "🥈", "🥉"];
  const lines = top.length
    ? top.map((signal, index) => {
      const rank = medals[index] || `${index + 1}.`;
      const url = `https://dexscreener.com/${signal.chain_id}/${signal.token_address}`;
      return `${rank} <a href="${url}">${escapeHtml(signal.token_symbol || "UNKNOWN")}</a>  <b>${signal.multiple.toFixed(2)}x</b>`;
    }).join("\n")
    : "No signals for this period yet.";
  const updatedAt = new Date().toLocaleTimeString("tr-TR", {
    hour: "2-digit", minute: "2-digit", timeZone: "Europe/Istanbul",
  });

  return {
    period,
    replyMarkup: keyboard(period),
    message: `🏆 <b>WHIZPER TOP SIGNALS</b>\n\n📊 <b>Group Stats</b>\n├ Period: <b>${config.label}</b>\n├ Signals: <b>${signals.length}</b>\n├ ≥1.5x: <b>${percentage(1.5).toFixed(1)}%</b>\n├ ≥2x Hit Rate: <b>${percentage(2).toFixed(1)}%</b>\n├ Median Peak: <b>${(median(multiples) || 1).toFixed(2)}x</b>\n└ Best Peak: <b>${(multiples[0] || 1).toFixed(2)}x</b>\n\n🔥 <b>TOP PERFORMERS</b>\n${lines}\n\n<i>Peak = the highest MCAP observed by the bot in the first 24 hours after the signal.</i>\n🤖 <b>Whizper Analytics</b> · Updated ${updatedAt}`,
  };
}

async function loadState() {
  try {
    return JSON.parse(await fs.readFile(STATE_PATH, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return {};
    throw error;
  }
}

async function saveState(state) {
  await fs.mkdir(path.dirname(STATE_PATH), { recursive: true });
  await fs.writeFile(STATE_PATH, JSON.stringify(state), "utf8");
}

async function publishLeaderboard(period = "24h") {
  const leaderboard = await buildLeaderboard(period);
  const chatId = process.env.TELEGRAM_SIGNAL_CHAT_ID;
  if (!chatId) throw new Error("TELEGRAM_SIGNAL_CHAT_ID tanımlı değil.");

  const result = await sendTelegramMessage(leaderboard.message, {
    chatId, replyMarkup: leaderboard.replyMarkup,
  });
  await saveState({ messageId: result.result.message_id });
  return { sent: true, period };
}

async function updateFromCallback(callbackQuery) {
  const period = String(callbackQuery.data || "").replace("whizper_lb:", "");
  if (!PERIODS[period]) return false;
  const leaderboard = await buildLeaderboard(period);
  await editTelegramMessage(leaderboard.message, {
    chatId: callbackQuery.message.chat.id,
    messageId: callbackQuery.message.message_id,
    replyMarkup: leaderboard.replyMarkup,
  });
  await answerTelegramCallbackQuery(callbackQuery.id);
  await saveState({ messageId: callbackQuery.message.message_id });
  return true;
}

async function startLeaderboardCallbackPolling() {
  let offset;
  while (true) {
    try {
      const response = await getTelegramUpdates(offset);
      for (const update of response.result || []) {
        offset = update.update_id + 1;
        if (update.callback_query?.data?.startsWith("whizper_lb:")) {
          await updateFromCallback(update.callback_query);
        }
      }
    } catch (error) {
      console.log("⚠️ Leaderboard button listener hatası:", error.message);
      await new Promise((resolve) => setTimeout(resolve, 5000));
    }
  }
}

module.exports = { publishLeaderboard, startLeaderboardCallbackPolling };
