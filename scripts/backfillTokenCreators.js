// Eski Solana sinyallerinin creator cüzdanını Helius'tan geriye dönük çıkarır.
// Kaldığı yerden devam eder: kayıtlı tokenlar atlanır, hata alanlar yazılmaz.
//
// Kullanım: node --env-file=.env scripts/backfillTokenCreators.js [--limit 20]
const { supabase } = require("../src/services/supabase");
const {
  findCreationSignatures,
  getParsedTransaction,
  feePayer,
} = require("../src/services/solana/solanaTokenRisk");

const PAGE_SIZE = 1000;
// Çalışan bot aynı Helius anahtarını kullanır; onu 429'a düşürmemek için yavaş gider.
const WORKERS = 1;
const TOKEN_DELAY_MS = 1500;
const RETRY_DELAYS_MS = [10000, 30000, 60000];
const MAX_CONSECUTIVE_FAILURES = 5;
const FLUSH_SIZE = 25;

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function measureWithRetry(tokenAddress) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await measureCreator(tokenAddress);
    } catch (error) {
      if (attempt >= RETRY_DELAYS_MS.length) throw error;
      await wait(RETRY_DELAYS_MS[attempt]);
    }
  }
}

function limitArgument() {
  const index = process.argv.indexOf("--limit");
  return index === -1 ? Infinity : Number(process.argv[index + 1]);
}

async function loadColumn(table, column, applyFilter = (query) => query) {
  const values = new Set();

  for (let from = 0; ; from += PAGE_SIZE) {
    const { data, error } = await applyFilter(
      supabase.from(table).select(column).order(column),
    ).range(from, from + PAGE_SIZE - 1);

    if (error) throw new Error(`${table} query error: ${error.message}`);

    for (const row of data || []) values.add(row[column]);
    if (!data || data.length < PAGE_SIZE) break;
  }

  return values;
}

async function measureCreator(tokenAddress) {
  const row = {
    token_address: tokenAddress,
    creator_wallet: null,
    creation_found: false,
    creation_signature: null,
    creation_slot: null,
    creation_block_time: null,
    source: "backfill",
    checked_at: new Date().toISOString(),
  };

  const creation = await findCreationSignatures(tokenAddress);
  if (!creation.found) return row;

  const transaction = await getParsedTransaction(creation.creation.signature);
  const creator = feePayer(transaction);
  if (!creator) return row;

  row.creator_wallet = creator;
  row.creation_found = true;
  row.creation_signature = creation.creation.signature;
  row.creation_slot = creation.creation.slot;
  row.creation_block_time = transaction.blockTime
    ? new Date(transaction.blockTime * 1000).toISOString()
    : null;
  return row;
}

async function saveRows(rows) {
  if (rows.length === 0) return;

  const { error } = await supabase
    .from("solana_token_creators")
    .upsert(rows, { onConflict: "token_address" });

  if (error) throw new Error(`Creator save error: ${error.message}`);
}

async function main() {
  const signalTokens = await loadColumn("signals", "token_address", (query) =>
    query.eq("chain_id", "solana"),
  );
  const savedTokens = await loadColumn("solana_token_creators", "token_address");
  const pending = [...signalTokens]
    .filter((token) => !savedTokens.has(token))
    .slice(0, limitArgument());

  console.log(`Tekil sinyal tokenı: ${signalTokens.size} | işlenecek: ${pending.length}`);

  const counts = { found: 0, notFound: 0, failed: 0 };
  let buffer = [];
  let next = 0;
  let consecutiveFailures = 0;

  async function worker() {
    while (next < pending.length) {
      const tokenAddress = pending[next++];

      try {
        const row = await measureWithRetry(tokenAddress);
        counts[row.creation_found ? "found" : "notFound"]++;
        buffer.push(row);
        consecutiveFailures = 0;
      } catch (error) {
        counts.failed++;
        console.log(`⚠️ ${tokenAddress}: ${error.message}`);
        if (++consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
          console.log("Üst üste hata sınırı aşıldı, durduruluyor.");
          break;
        }
      }

      await wait(TOKEN_DELAY_MS);

      if (buffer.length >= FLUSH_SIZE) {
        const rows = buffer;
        buffer = [];
        await saveRows(rows);
        console.log(`${next}/${pending.length} | ${JSON.stringify(counts)}`);
      }
    }
  }

  await Promise.all(Array.from({ length: WORKERS }, worker));
  await saveRows(buffer);

  console.log(`Bitti: ${JSON.stringify(counts)}`);
}

main().catch((error) => {
  console.log("Backfill durdu:", error.message);
  process.exit(1);
});
