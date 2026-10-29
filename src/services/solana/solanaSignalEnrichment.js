const { supabase } = require("../supabase");

const HELIUS_RPC_URL =
  process.env.HELIUS_RPC_URL ||
  process.env.SOLANA_RPC_URL ||
  (process.env.HELIUS_API_KEY
    ? `https://mainnet.helius-rpc.com/?api-key=${process.env.HELIUS_API_KEY}`
    : null);

const HOLDER_PAGE_LIMIT = 1000;
const TOP_HOLDER_LIMIT = 20;
const SNAPSHOT_BATCH_LIMIT = 3;

const SNAPSHOT_WINDOWS = [
  { type: "signal", minutes: 0, maxMinutes: 5 },
  { type: "5m", minutes: 5, maxMinutes: 15 },
  { type: "15m", minutes: 15, maxMinutes: 60 },
  { type: "1h", minutes: 60, maxMinutes: 360 },
  { type: "6h", minutes: 360, maxMinutes: 1440 },
  { type: "24h", minutes: 1440, maxMinutes: 2880 },
];

function isSolanaSignal({ chainId, tokenAddress }) {
  return chainId === "solana" && typeof tokenAddress === "string" && tokenAddress.length > 20;
}

async function heliusRpc(method, params) {
  if (!HELIUS_RPC_URL) {
    throw new Error("HELIUS_RPC_URL veya SOLANA_RPC_URL tanımlı değil");
  }

  const response = await fetch(HELIUS_RPC_URL, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: `whizper-${method}`,
      method,
      params,
    }),
  });

  if (!response.ok) {
    throw new Error(`Helius ${method} HTTP ${response.status}`);
  }

  const payload = await response.json();
  if (payload.error) {
    throw new Error(`Helius ${method}: ${payload.error.message || "RPC error"}`);
  }

  return payload.result;
}

function asFiniteNumber(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function percent(value, total) {
  if (!Number.isFinite(value) || !Number.isFinite(total) || total <= 0) return null;
  return (value / total) * 100;
}

async function fetchHolderSnapshot(tokenAddress) {
  const result = await heliusRpc("getTokenAccounts", {
    page: 1,
    limit: HOLDER_PAGE_LIMIT,
    mint: tokenAddress,
    displayOptions: {},
  });

  const accounts = Array.isArray(result?.token_accounts) ? result.token_accounts : [];
  const holders = new Map();

  for (const account of accounts) {
    const owner = account?.owner;
    const amount = asFiniteNumber(account?.amount) || 0;
    if (!owner || amount <= 0) continue;
    holders.set(owner, (holders.get(owner) || 0) + amount);
  }

  const ranked = [...holders.entries()]
    .map(([owner, amount]) => ({ owner, amount }))
    .sort((a, b) => b.amount - a.amount);
  const totalAmount = ranked.reduce((sum, holder) => sum + holder.amount, 0);

  return {
    holderCount: ranked.length,
    totalAmount,
    topHolders: ranked.slice(0, TOP_HOLDER_LIMIT).map((holder) => ({
      owner: holder.owner,
      amount: holder.amount,
      sharePercent: percent(holder.amount, totalAmount),
    })),
    topHolderPercent: percent(ranked[0]?.amount || 0, totalAmount),
    top5HolderPercent: percent(
      ranked.slice(0, 5).reduce((sum, holder) => sum + holder.amount, 0),
      totalAmount,
    ),
    top10HolderPercent: percent(
      ranked.slice(0, 10).reduce((sum, holder) => sum + holder.amount, 0),
      totalAmount,
    ),
    accountCount: accounts.length,
    truncated: accounts.length >= HOLDER_PAGE_LIMIT,
  };
}

async function saveEnrichment(row) {
  const { data, error } = await supabase
    .from("solana_signal_enrichment")
    .upsert(row, { onConflict: "signal_id" })
    .select()
    .maybeSingle();

  if (error) throw new Error(`Solana enrichment Supabase error: ${error.message}`);
  return data;
}

async function saveSnapshot(row) {
  const { data, error } = await supabase
    .from("solana_signal_snapshots")
    .upsert(row, { onConflict: "signal_id,snapshot_type" })
    .select()
    .maybeSingle();

  if (error) throw new Error(`Solana snapshot Supabase error: ${error.message}`);
  return data;
}

function toSnapshotRow({ signalId, chainId, tokenAddress, tokenSymbol, snapshotType, holders }) {
  return {
    signal_id: signalId,
    chain_id: chainId,
    token_address: tokenAddress,
    token_symbol: tokenSymbol || null,
    snapshot_type: snapshotType,
    snapshot_at: new Date().toISOString(),
    holder_count: holders.holderCount,
    top_holder_percent: holders.topHolderPercent,
    top_5_holder_percent: holders.top5HolderPercent,
    top_10_holder_percent: holders.top10HolderPercent,
    provider: "helius",
    status: "SUCCESS",
    error_message: null,
  };
}

async function enrichSolanaSignal({ signalId, chainId, tokenAddress, tokenSymbol }) {
  if (!isSolanaSignal({ chainId, tokenAddress })) {
    return { skipped: true, reason: "NOT_SOLANA" };
  }

  try {
    const holders = await fetchHolderSnapshot(tokenAddress);

    await saveSnapshot(
      toSnapshotRow({
        signalId,
        chainId,
        tokenAddress,
        tokenSymbol,
        snapshotType: "signal",
        holders,
      }),
    );

    const row = {
      signal_id: signalId,
      chain_id: chainId,
      token_address: tokenAddress,
      token_symbol: tokenSymbol || null,
      checked_at: new Date().toISOString(),
      holder_count: holders.holderCount,
      top_holder_percent: holders.topHolderPercent,
      top_5_holder_percent: holders.top5HolderPercent,
      top_10_holder_percent: holders.top10HolderPercent,
      provider: "helius",
      status: "SUCCESS",
      error_message: null,
      updated_at: new Date().toISOString(),
    };

    const saved = await saveEnrichment(row);
    console.log(
      `🟣 HELIUS ENRICHMENT → $${tokenSymbol || "UNKNOWN"} | holders=${holders.holderCount} | top10=${holders.top10HolderPercent?.toFixed?.(2) ?? "N/A"}%`,
    );
    return { success: true, data: saved };
  } catch (error) {
    try {
      await saveEnrichment({
        signal_id: signalId,
        chain_id: chainId,
        token_address: tokenAddress,
        token_symbol: tokenSymbol || null,
        checked_at: new Date().toISOString(),
        provider: "helius",
        status: "ERROR",
        error_message: error.message,
        updated_at: new Date().toISOString(),
      });
    } catch (saveError) {
      console.log("⚠️ Helius hata kaydı yazılamadı:", saveError.message);
    }
    throw error;
  }
}

function getDueSnapshotType(detectedAt, existingTypes) {
  const ageMinutes = (Date.now() - new Date(detectedAt).getTime()) / 60000;
  if (!Number.isFinite(ageMinutes) || ageMinutes < 0) return null;

  return (
    SNAPSHOT_WINDOWS.find(
      (window) =>
        !existingTypes.has(window.type) &&
        ageMinutes >= window.minutes &&
        ageMinutes < window.maxMinutes,
    )?.type || null
  );
}

async function processSolanaSignalSnapshots() {
  const since = new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString();
  const { data: signals, error: signalError } = await supabase
    .from("signals")
    .select("id, chain_id, token_address, token_symbol, detected_at")
    .eq("chain_id", "solana")
    .gte("detected_at", since)
    .order("detected_at", { ascending: true })
    .limit(100);

  if (signalError) throw new Error(`Solana snapshot signals error: ${signalError.message}`);
  if (!signals?.length) return { processed: 0, due: 0 };

  const signalIds = signals.map((signal) => signal.id);
  const { data: snapshots, error: snapshotError } = await supabase
    .from("solana_signal_snapshots")
    .select("signal_id, snapshot_type")
    .in("signal_id", signalIds);

  if (snapshotError) throw new Error(`Solana snapshot lookup error: ${snapshotError.message}`);

  const existingBySignal = new Map();
  for (const snapshot of snapshots || []) {
    if (!existingBySignal.has(snapshot.signal_id)) existingBySignal.set(snapshot.signal_id, new Set());
    existingBySignal.get(snapshot.signal_id).add(snapshot.snapshot_type);
  }

  const due = [];
  for (const signal of signals) {
    const type = getDueSnapshotType(
      signal.detected_at,
      existingBySignal.get(signal.id) || new Set(),
    );
    if (type) due.push({ signal, type });
    if (due.length >= SNAPSHOT_BATCH_LIMIT) break;
  }

  for (const item of due) {
    try {
      const holders = await fetchHolderSnapshot(item.signal.token_address);
      await saveSnapshot(
        toSnapshotRow({
          signalId: item.signal.id,
          chainId: item.signal.chain_id,
          tokenAddress: item.signal.token_address,
          tokenSymbol: item.signal.token_symbol,
          snapshotType: item.type,
          holders,
        }),
      );
      console.log(
        `🟣 HELIUS SNAPSHOT ${item.type} → $${item.signal.token_symbol || "UNKNOWN"} | holders=${holders.holderCount}`,
      );
    } catch (error) {
      console.log(
        `⚠️ Helius ${item.type} snapshot başarısız (${item.signal.token_address}):`,
        error.message,
      );
    }
  }

  return { processed: due.length, due: due.length };
}

module.exports = {
  heliusRpc,
  enrichSolanaSignal,
  fetchHolderSnapshot,
  processSolanaSignalSnapshots,
};
