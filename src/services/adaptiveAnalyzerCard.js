const fs = require("fs/promises");
const path = require("path");

const { getAdaptiveModel } = require("./adaptiveModel");
const {
  sendTelegramMessage,
  editTelegramMessage,
  pinTelegramMessage,
} = require("./telegram");

const STATE_PATH = path.join(
  process.cwd(),
  "runtime",
  "adaptive-analyzer-card-state.json",
);

function compactNumber(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return "N/A";
  if (number >= 1_000_000) return `$${(number / 1_000_000).toFixed(2)}M`;
  if (number >= 1_000) return `$${(number / 1_000).toFixed(1)}K`;
  return `$${number.toFixed(0)}`;
}

function metricRange(feature, formatter = compactNumber) {
  const p25 = Number(feature?.p25);
  const p75 = Number(feature?.p75);
  if (!Number.isFinite(p25) || !Number.isFinite(p75)) return "N/A";
  return `${formatter(p25)} – ${formatter(p75)}`;
}

function minutes(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return "N/A";
  if (number < 60) return `${Math.round(number)}m`;
  return `${(number / 60).toFixed(1)}h`;
}

function count(value) {
  const number = Number(value);
  return Number.isFinite(number) ? String(Math.round(number)) : "N/A";
}

function buildAdaptiveAnalyzerCard(profile) {
  const elite = profile?.eliteSignalPerformance;
  const features = elite?.elite?.features || {};
  const updatedAt = new Date().toLocaleTimeString("tr-TR", {
    hour: "2-digit",
    minute: "2-digit",
    timeZone: "Europe/Istanbul",
  });

  if (!elite?.reliable) {
    return `🧠 <b>WHIZPER ADAPTIVE ANALYZER</b>\n\n⏳ The elite profile is not reliable yet.\nWaiting for complete first-24h performance data for the top 50 signals.\n\n🤖 <b>Whizper Analytics</b> · Updated ${updatedAt}`;
  }

  const cutoffMultiple = (1 + Number(elite.cutoffChangePercent) / 100).toFixed(2);
  return `🧠 <b>WHIZPER ADAPTIVE ANALYZER</b>\n\n🎯 <b>Elite Signal Profile</b>\n├ Training Signals: <b>${elite.sample}</b>\n├ Elite Cohort: <b>Top ${elite.eliteSample}</b>\n├ Elite Cutoff: <b>${cutoffMultiple}x</b>\n└ Peak Window: <b>First 24H</b>\n\n📐 <b>QUALITY PROFILE</b>\n├ MCAP: <b>${metricRange(features.marketCap)}</b>\n├ Liquidity: <b>${metricRange(features.liquidity)}</b>\n├ Volume 5m: <b>${metricRange(features.volume5m)}</b>\n├ Volume 1h: <b>${metricRange(features.volume1h)}</b>\n├ Pair Age: <b>${metricRange(features.pairAge, minutes)}</b>\n├ Buys 5m: <b>${metricRange(features.buys5m, count)}</b>\n└ Sells 5m: <b>${metricRange(features.sells5m, count)}</b>\n\n<i>These ranges are not buy or sell recommendations; they describe the high-performing entry profile learned by Adaptive Score.</i>\n🤖 <b>Whizper Analytics</b> · Updated ${updatedAt}`;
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

async function ensurePinned(chatId, messageId) {
  try {
    await pinTelegramMessage(chatId, messageId);
  } catch (error) {
    // Kart zaten gönderilmiş/güncellenmiş olabilir; sabitleme hatası onun
    // yayınlanmasını başarısız saymamalı.
    console.log("⚠️ Adaptive Analyzer kartı sabitlenemedi:", error.message);
  }
}

async function publishAdaptiveAnalyzerCard() {
  const { historicalProfile } = await getAdaptiveModel();
  const message = buildAdaptiveAnalyzerCard(historicalProfile);
  const chatId = process.env.TELEGRAM_SIGNAL_CHAT_ID;
  if (!chatId) throw new Error("TELEGRAM_SIGNAL_CHAT_ID tanımlı değil.");

  const state = await loadState();
  if (state.messageId) {
    try {
      await editTelegramMessage(message, { chatId, messageId: state.messageId });
      await ensurePinned(chatId, state.messageId);
      return { updated: true };
    } catch (error) {
      console.log("⚠️ Adaptive Analyzer kartı düzenlenemedi, yenisi oluşturuluyor:", error.message);
    }
  }

  const result = await sendTelegramMessage(message, { chatId });
  await saveState({ messageId: result.result.message_id });
  await ensurePinned(chatId, result.result.message_id);
  return { created: true };
}

module.exports = { publishAdaptiveAnalyzerCard };
