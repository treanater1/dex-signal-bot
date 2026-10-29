const { supabase } = require("./supabase");

const ACTIVE_SIGNAL_HOURS = 24;
const PAGE_SIZE = 1000;

async function getActiveSignals() {
  const since = new Date(
    Date.now() - ACTIVE_SIGNAL_HOURS * 60 * 60 * 1000
  ).toISOString();

  const signals = [];
  let from = 0;

  while (true) {
    const { data, error } = await supabase
      .from("signals")
      .select(
        `
        id,
        token_address,
        token_symbol,
        chain_id,
        market_cap,
        detected_at,
        telegram_message_id,
        telegram_channel_message_id,
        max_market_cap,
        max_change_percent,
        min_market_cap,
        min_change_percent
      `
      )
      .gte("detected_at", since)
      .order("detected_at", { ascending: false })
      .range(from, from + PAGE_SIZE - 1);

    if (error) {
      throw new Error(`Active signals error: ${error.message}`);
    }

    const page = data || [];
    signals.push(...page);

    if (page.length < PAGE_SIZE) {
      break;
    }

    from += PAGE_SIZE;
  }

  if (signals.length === 0) {
    return [];
  }

  const signalIds = signals.map((signal) => signal.id);
  const updates = [];

  for (let i = 0; i < signalIds.length; i += PAGE_SIZE) {
    const batchIds = signalIds.slice(i, i + PAGE_SIZE);

    const { data, error: updatesError } = await supabase
      .from("signal_updates")
      .select("signal_id, update_type, change_percent")
      .in("signal_id", batchIds);

    if (updatesError) {
      throw new Error(`Signal updates lookup error: ${updatesError.message}`);
    }

    updates.push(...(data || []));
  }

  const updateMap = new Map();

  for (const update of updates) {
    if (!updateMap.has(update.signal_id)) {
      updateMap.set(update.signal_id, new Set());
    }

    updateMap.get(update.signal_id).add(update.update_type);
  }

  return signals.map((signal) => ({
    ...signal,
    existingUpdateTypes: updateMap.get(signal.id) || new Set(),
  }));
}

async function saveSignalUpdate({
  signalId,
  updateType,
  initialMarketCap,
  currentMarketCap,
  changePercent,
}) {
  const payload = {
    signal_id: signalId,
    update_type: updateType,
    initial_market_cap: initialMarketCap,
    current_market_cap: currentMarketCap,
    change_percent: changePercent,
  };

  const { data, error } = await supabase
    .from("signal_updates")
    .upsert(
      payload,
      {
        onConflict: "signal_id,update_type",
        ignoreDuplicates: true,
      },
    )
    .select()
    .maybeSingle();

  if (error) {
    // SQL tekillik indeksi henüz eklenmediyse mevcut davranış bozulmasın.
    // Bu fallback tek süreçte tekrarları önler; tam yarış koruması için
    // database/deduplicate_signal_updates.sql yine de gereklidir.
    if (error.code === "42P10") {
      const { data: existing, error: lookupError } = await supabase
        .from("signal_updates")
        .select("id")
        .eq("signal_id", signalId)
        .eq("update_type", updateType)
        .limit(1)
        .maybeSingle();

      if (lookupError) {
        throw new Error(`Signal update lookup error: ${lookupError.message}`);
      }

      if (existing) {
        return null;
      }

      const { data: inserted, error: insertError } = await supabase
        .from("signal_updates")
        .insert(payload)
        .select()
        .single();

      if (insertError) {
        throw new Error(`Signal update save error: ${insertError.message}`);
      }

      return inserted;
    }

    throw new Error(`Signal update save error: ${error.message}`);
  }

  return data;
}

function getMilestoneLevel(updateType) {
  if (updateType === "2x") {
    return 100;
  }

  if (
    typeof updateType === "string" &&
    updateType.startsWith("+") &&
    updateType.endsWith("%")
  ) {
    const level = Number(updateType.slice(1, -1));

    if (Number.isFinite(level)) {
      return level;
    }
  }

  return null;
}

function isTelegramMilestoneLevel(level) {
  return level === 50 || (level >= 100 && level % 100 === 0);
}

async function checkAndSaveUpdate({ signal, currentMarketCap }) {
  if (
    !signal ||
    signal.id === undefined ||
    signal.market_cap === null ||
    currentMarketCap === null ||
    currentMarketCap === undefined
  ) {
    return [];
  }

  const initialMarketCap = Number(signal.market_cap);
  const currentMcap = Number(currentMarketCap);

  if (
    !Number.isFinite(initialMarketCap) ||
    !Number.isFinite(currentMcap) ||
    initialMarketCap <= 0
  ) {
    return [];
  }

  const changePercent =
    ((currentMcap - initialMarketCap) / initialMarketCap) * 100;

  const existingTypes = signal.existingUpdateTypes || new Set();

  const newUpdates = [];

  // ============================================================
  // 15 MIN UPDATE
  // ============================================================

  const signalDetectedAt = new Date(signal.detected_at);

  const ageMinutes = (Date.now() - signalDetectedAt.getTime()) / 60000;

  if (
    Number.isFinite(ageMinutes) &&
    ageMinutes >= 15 &&
    !existingTypes.has("15m") &&
    currentMcap >= initialMarketCap
  ) {
    const update = await saveSignalUpdate({
      signalId: signal.id,
      updateType: "15m",
      initialMarketCap,
      currentMarketCap: currentMcap,
      changePercent,
    });

    if (update) {
      newUpdates.push(update);
    }
  }

  // ============================================================
  // %50 MILESTONE SYSTEM
  // ============================================================

  if (changePercent >= 50) {
    const highestReachedLevel = Math.floor(changePercent / 50) * 50;

    const existingMilestones = new Set();

    for (const updateType of existingTypes) {
      const level = getMilestoneLevel(updateType);

      if (level !== null) {
        existingMilestones.add(level);
      }
    }

    let highestNewTelegramMilestone = null;

    // ------------------------------------------------------------
    // DB'YE EKSİK TÜM MILESTONE'LARI KAYDET
    // ------------------------------------------------------------

    for (let level = 50; level <= highestReachedLevel; level += 50) {
      if (existingMilestones.has(level)) {
        continue;
      }

      const updateType = level === 100 ? "2x" : `+${level}%`;

      const update = await saveSignalUpdate({
        signalId: signal.id,
        updateType,
        initialMarketCap,
        currentMarketCap: currentMcap,
        changePercent,
      });

      // Başka bir bot süreci aynı milestone'u arada yazdıysa Telegram'a
      // ikinci bildirim göndermeyiz.
      if (!update) {
        existingMilestones.add(level);
        continue;
      }

      // Telegram yalnızca +50%, 2x, 3x, 4x ... seviyelerini alır.
      // +150%, +250% gibi ara seviyeler DB'de saklanır fakat bildirim olmaz.
      if (
        isTelegramMilestoneLevel(level) &&
        (highestNewTelegramMilestone === null ||
          level > highestNewTelegramMilestone.level)
      ) {
        highestNewTelegramMilestone = {
          level,
          update,
        };
      }

      existingMilestones.add(level);
    }

    // ------------------------------------------------------------
    // TELEGRAM'A SADECE EN YÜKSEK YENİ BİLDİRİM MILESTONE'UNU DÖNDÜR
    // ------------------------------------------------------------

    if (highestNewTelegramMilestone) {
      newUpdates.push(highestNewTelegramMilestone.update);
    }
  }

  return newUpdates;
}

module.exports = {
  getActiveSignals,
  saveSignalUpdate,
  checkAndSaveUpdate,
};
