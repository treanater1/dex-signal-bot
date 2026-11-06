// SOLANA TOKEN RISK ÖLÇÜMÜ (yalnızca ölçüm, karar vermez)
//
// 1) Dev payı      → creator cüzdanının ölçüm anındaki payı
// 2) Bundle oranı  → oluşturma slot'unda gerçek cüzdanların aldığı toplam pay
// 3) Rug geçmişi   → aynı creator'ın daha önce rug olan tokenları
//
// Sonuçlar solana_token_risk tablosuna yazılır. Sinyal, filtre ve paper trade
// kararları bu değerleri KULLANMAZ; eşikler veriye bakıldıktan sonra seçilecek.
const { PublicKey } = require("@solana/web3.js");
const { supabase } = require("../supabase");
const { heliusRpc } = require("./solanaSignalEnrichment");
const { DEAD_OUTCOME_STATUSES } = require("../outcomeStatus");

const SIGNATURE_PAGE_LIMIT = 1000;
// Çok aktif tokenlarda oluşturma işlemine inmek pahalıdır; sınırı aşarsa
// creation bulunamadı olarak işaretlenir.
const MAX_SIGNATURE_PAGES = 15;
const MAX_BUNDLE_TRANSACTIONS = 40;
const HOLDER_PAGE_LIMIT = 1000;
const MAX_HOLDER_PAGES = 5;
const MAX_QUEUE_LENGTH = 300;
const DEV_SELL_PAGE_LIMIT = 100;
const MAX_DEV_SELL_PAGES = 5;
const TOP_HOLDER_COUNT = 10;

const queue = [];
const queuedTokens = new Set();
let queueRunning = false;

function percentOf(amount, supply) {
  if (typeof amount !== "bigint" || typeof supply !== "bigint" || supply <= 0n) {
    return null;
  }
  // 4 ondalık hassasiyet; bigint taşmasını önlemek için önce ölçeklenir.
  return Number((amount * 1_000_000n) / supply) / 10_000;
}

function toBigInt(value) {
  try {
    return BigInt(String(value ?? "0"));
  } catch {
    return 0n;
  }
}

// Gerçek cüzdanlar ed25519 eğrisi üzerindedir; havuz, bonding curve ve
// program hesapları (PDA) eğri dışındadır.
function isWalletAddress(address) {
  try {
    return PublicKey.isOnCurve(new PublicKey(address).toBytes());
  } catch {
    return false;
  }
}

const ASCENDING_HISTORY_LIMIT = 100;

/**
 * Oluşturma işlemini ve aynı slot'taki işlemleri döndürür. Önce Helius'un
 * eskiden yeniye sıralı geçmişi denenir (tek çağrı); desteklenmezse imzalar
 * yeniden eskiye sayfalanır.
 */
async function findCreationSignatures(mint) {
  try {
    const result = await heliusRpc("getTransactionsForAddress", [
      mint,
      { sortOrder: "asc", limit: ASCENDING_HISTORY_LIMIT, transactionDetails: "signatures" },
    ]);
    const entries = Array.isArray(result?.data) ? result.data : [];
    const successful = entries.filter((entry) => entry.err === null);
    const creation = successful[0];

    if (creation) {
      const sameSlot = successful.filter((entry) => entry.slot === creation.slot);
      return {
        found: true,
        pages: 1,
        creation,
        sameSlot,
        // Sayfanın tamamı aynı slot'taysa slot'un devamı görülmemiş olabilir.
        sameSlotTruncated:
          entries.length >= ASCENDING_HISTORY_LIMIT && sameSlot.length === successful.length,
      };
    }
  } catch (error) {
    console.log("⚠️ getTransactionsForAddress kullanılamadı, sayfalamaya geçiliyor:", error.message);
  }

  return findCreationSignaturesByPaging(mint);
}

/**
 * Mint'e dokunan tüm imzaları yeniden eskiye sayfalar; en eskiye ulaşınca
 * oluşturma işlemini ve aynı slot'taki işlemleri döndürür.
 */
async function findCreationSignaturesByPaging(mint) {
  const signatures = [];
  let before;
  let pages = 0;

  while (pages < MAX_SIGNATURE_PAGES) {
    const page = await heliusRpc("getSignaturesForAddress", [
      mint,
      { limit: SIGNATURE_PAGE_LIMIT, ...(before ? { before } : {}) },
    ]);
    pages++;

    if (!Array.isArray(page) || page.length === 0) break;
    signatures.push(...page);
    if (page.length < SIGNATURE_PAGE_LIMIT) {
      const successful = signatures.filter((entry) => entry.err === null);
      const creation = successful[successful.length - 1];
      if (!creation) return { found: false, pages };

      const sameSlot = successful.filter((entry) => entry.slot === creation.slot);
      return { found: true, pages, creation, sameSlot };
    }

    before = page[page.length - 1].signature;
  }

  return { found: false, pages };
}

async function getParsedTransaction(signature) {
  return heliusRpc("getTransaction", [
    signature,
    { encoding: "jsonParsed", maxSupportedTransactionVersion: 1, commitment: "confirmed" },
  ]);
}

function feePayer(transaction) {
  const key = transaction?.transaction?.message?.accountKeys?.[0];
  return typeof key === "string" ? key : key?.pubkey || null;
}

// İşlemdeki mint bakiyesi değişimi (ham birim) → owner başına net değişim.
function mintDeltasByOwner(transaction, mint) {
  const totals = new Map();
  const add = (balances, sign) => {
    for (const balance of balances || []) {
      if (balance.mint !== mint || !balance.owner) continue;
      const amount = toBigInt(balance.uiTokenAmount?.amount);
      totals.set(balance.owner, (totals.get(balance.owner) || 0n) + sign * amount);
    }
  };

  add(transaction?.meta?.preTokenBalances, -1n);
  add(transaction?.meta?.postTokenBalances, 1n);
  return totals;
}

async function fetchHolderBalances(mint) {
  const holders = new Map();
  let scanned = 0;
  let truncated = false;

  for (let page = 1; page <= MAX_HOLDER_PAGES; page++) {
    const result = await heliusRpc("getTokenAccounts", {
      page,
      limit: HOLDER_PAGE_LIMIT,
      mint,
      displayOptions: {},
    });
    const accounts = Array.isArray(result?.token_accounts) ? result.token_accounts : [];
    scanned += accounts.length;

    for (const account of accounts) {
      if (!account?.owner) continue;
      holders.set(account.owner, (holders.get(account.owner) || 0n) + toBigInt(account.amount));
    }

    if (accounts.length < HOLDER_PAGE_LIMIT) break;
    if (page === MAX_HOLDER_PAGES) truncated = true;
  }

  return { holders, scanned, truncated };
}

function accountKeyAt(transaction, index) {
  const key = transaction?.transaction?.message?.accountKeys?.[index];
  return typeof key === "string" ? key : key?.pubkey || null;
}

// Havuz/bonding curve gibi program hesapları hariç en büyük sahiplerin payı.
function walletConcentration(holders, supply) {
  const ranked = [...holders]
    .filter(([owner, amount]) => amount > 0n && isWalletAddress(owner))
    .map(([, amount]) => amount)
    .sort((left, right) => (left > right ? -1 : left < right ? 1 : 0));

  const topSum = ranked.slice(0, TOP_HOLDER_COUNT).reduce((sum, amount) => sum + amount, 0n);
  return {
    topHolderPercent: percentOf(ranked[0] || 0n, supply),
    top10Percent: percentOf(topSum, supply),
  };
}

/**
 * Dev'in oluşturma anında aldığı token hesabından ilk çıkışı bulur.
 * Çıkış satış veya başka cüzdana transfer olabilir; ikisi de "dev elden çıkardı"
 * anlamına gelir. Sadece başarılı işlemler taranır (başarısız sniper işlemleri
 * bu hesabı referans edip gürültü yaratır).
 */
async function findDevFirstOutflow({ mint, creator, creationTx }) {
  const devBalance = (creationTx?.meta?.postTokenBalances || []).find(
    (balance) => balance.mint === mint && balance.owner === creator,
  );
  if (!devBalance) return { status: "no_initial_position" };

  const devTokenAccount = accountKeyAt(creationTx, devBalance.accountIndex);
  if (!devTokenAccount) return { status: "no_initial_position" };

  let paginationToken;
  for (let page = 0; page < MAX_DEV_SELL_PAGES; page++) {
    const result = await heliusRpc("getTransactionsForAddress", [
      devTokenAccount,
      {
        sortOrder: "asc",
        limit: DEV_SELL_PAGE_LIMIT,
        transactionDetails: "full",
        encoding: "jsonParsed",
        maxSupportedTransactionVersion: 1,
        filters: { status: "succeeded" },
        ...(paginationToken ? { paginationToken } : {}),
      },
    ]);

    for (const transaction of result?.data || []) {
      const delta = mintDeltasByOwner(transaction, mint).get(creator) || 0n;
      if (delta < 0n) {
        return {
          status: "sold",
          devTokenAccount,
          soldAt: transaction.blockTime ? new Date(transaction.blockTime * 1000).toISOString() : null,
          secondsAfterCreation:
            transaction.blockTime && creationTx.blockTime
              ? transaction.blockTime - creationTx.blockTime
              : null,
          amount: -delta,
        };
      }
    }

    paginationToken = result?.paginationToken;
    if (!paginationToken) return { status: "not_sold", devTokenAccount };
  }

  return { status: "unknown_truncated", devTokenAccount };
}

async function getCreatorHistory(creator, mint) {
  const { data: priorTokens, error } = await supabase
    .from("solana_token_risk")
    .select("token_address")
    .eq("creator_wallet", creator)
    .neq("token_address", mint);

  if (error) throw new Error(`Creator history error: ${error.message}`);

  const addresses = (priorTokens || []).map((row) => row.token_address);
  if (addresses.length === 0) {
    return { priorTokenCount: 0, priorRugCount: 0, priorRugTokens: [] };
  }

  const { data: candidates, error: candidateError } = await supabase
    .from("profile_candidates")
    .select("token_address, profile_candidate_outcomes(outcome_status)")
    .eq("chain_id", "solana")
    .in("token_address", addresses);

  if (candidateError) throw new Error(`Creator rug lookup error: ${candidateError.message}`);

  const rugTokens = new Set();
  for (const candidate of candidates || []) {
    const dead = (candidate.profile_candidate_outcomes || []).some((outcome) =>
      DEAD_OUTCOME_STATUSES.has(outcome.outcome_status),
    );
    if (dead) rugTokens.add(candidate.token_address);
  }

  return {
    priorTokenCount: addresses.length,
    priorRugCount: rugTokens.size,
    priorRugTokens: [...rugTokens],
  };
}

async function measureTokenRisk(mint) {
  const row = {
    chain_id: "solana",
    token_address: mint,
    checked_at: new Date().toISOString(),
  };
  const partialReasons = [];

  const supplyResult = await heliusRpc("getTokenSupply", [mint]);
  const supply = toBigInt(supplyResult?.value?.amount);
  row.token_supply = supply > 0n ? supply.toString() : null;

  const [creationResult, holderResult] = await Promise.all([
    findCreationSignatures(mint),
    fetchHolderBalances(mint),
  ]);

  const { holders } = holderResult;
  row.signature_pages = creationResult.pages;
  row.holder_accounts_scanned = holderResult.scanned;
  row.holders_truncated = holderResult.truncated;
  if (holderResult.truncated) partialReasons.push("holders_truncated");

  const concentration = walletConcentration(holders, supply);
  row.top_holder_ex_pool_percent = concentration.topHolderPercent;
  row.top10_ex_pool_percent = concentration.top10Percent;

  if (!creationResult.found) {
    row.creation_found = false;
    partialReasons.push("creation_not_found");
  } else {
    const creationTx = await getParsedTransaction(creationResult.creation.signature);
    const creator = feePayer(creationTx);

    row.creation_found = true;
    row.creation_signature = creationResult.creation.signature;
    row.creation_slot = creationResult.creation.slot;
    row.creation_block_time = creationResult.creation.blockTime
      ? new Date(creationResult.creation.blockTime * 1000).toISOString()
      : null;
    row.creator_wallet = creator;

    // Dev payı: ölçüm anındaki bakiye. Holder listesi kesildiyse dev görünmeyebilir.
    if (creator && holders.has(creator)) {
      row.dev_hold_percent = percentOf(holders.get(creator), supply);
    } else if (!holderResult.truncated) {
      row.dev_hold_percent = 0;
    }

    // Bundle: oluşturma slot'undaki işlemlerde gerçek cüzdanların net alımı.
    const bundleSignatures = creationResult.sameSlot.slice(0, MAX_BUNDLE_TRANSACTIONS);
    row.bundle_tx_count = creationResult.sameSlot.length;
    row.bundle_truncated =
      creationResult.sameSlot.length > MAX_BUNDLE_TRANSACTIONS ||
      Boolean(creationResult.sameSlotTruncated);
    if (row.bundle_truncated) partialReasons.push("bundle_truncated");

    // Slot boyunca net değişim: aynı slot'ta alıp satan cüzdan çift sayılmaz.
    const netByOwner = new Map();
    for (const entry of bundleSignatures) {
      const transaction =
        entry.signature === creationResult.creation.signature
          ? creationTx
          : await getParsedTransaction(entry.signature);

      for (const [owner, delta] of mintDeltasByOwner(transaction, mint)) {
        netByOwner.set(owner, (netByOwner.get(owner) || 0n) + delta);
      }
    }

    const acquiredByWallet = new Map(
      [...netByOwner].filter(([owner, net]) => net > 0n && isWalletAddress(owner)),
    );

    const bundleAcquired = [...acquiredByWallet.values()].reduce((sum, value) => sum + value, 0n);
    const bundleStillHeld = [...acquiredByWallet.keys()].reduce(
      (sum, owner) => sum + (holders.get(owner) || 0n),
      0n,
    );

    row.bundle_wallet_count = acquiredByWallet.size;
    row.bundle_percent = percentOf(bundleAcquired, supply);
    row.bundle_current_hold_percent = percentOf(bundleStillHeld, supply);
    row.dev_initial_buy_percent = percentOf(acquiredByWallet.get(creator) || 0n, supply);

    if (creator) {
      const outflow = await findDevFirstOutflow({ mint, creator, creationTx });
      row.dev_sell_status = outflow.status;
      row.dev_token_account = outflow.devTokenAccount || null;
      row.dev_first_sell_at = outflow.soldAt || null;
      row.dev_first_sell_seconds_after_creation = outflow.secondsAfterCreation ?? null;
      row.dev_first_sell_percent = outflow.amount ? percentOf(outflow.amount, supply) : null;
      if (outflow.status === "unknown_truncated") partialReasons.push("dev_sell_truncated");
    }

    if (creator) {
      const history = await getCreatorHistory(creator, mint);
      row.creator_prior_token_count = history.priorTokenCount;
      row.creator_prior_rug_count = history.priorRugCount;
      row.creator_prior_rug_tokens = history.priorRugTokens;
    }
  }

  row.status = partialReasons.length > 0 ? "PARTIAL" : "SUCCESS";
  row.error_message = partialReasons.length > 0 ? partialReasons.join(",") : null;
  return row;
}

async function saveRiskRow(row) {
  const { error } = await supabase
    .from("solana_token_risk")
    .upsert(row, { onConflict: "token_address" });

  if (error) throw new Error(`Token risk save error: ${error.message}`);
}

async function processQueue() {
  if (queueRunning) return;
  queueRunning = true;

  try {
    while (queue.length > 0) {
      const { tokenAddress, candidateId } = queue.shift();

      try {
        const row = await measureTokenRisk(tokenAddress);
        row.candidate_id = candidateId || null;
        await saveRiskRow(row);
        console.log(
          `🛡️ RISK → ${tokenAddress} | dev=${row.dev_hold_percent ?? "N/A"}% | ` +
            `ilk satış=${row.dev_first_sell_seconds_after_creation ?? row.dev_sell_status ?? "N/A"}${row.dev_first_sell_seconds_after_creation != null ? "s" : ""} | ` +
            `top10=${row.top10_ex_pool_percent ?? "N/A"}% | ` +
            `bundle=${row.bundle_percent ?? "N/A"}% (${row.bundle_wallet_count ?? "?"} cüzdan) | ` +
            `önceki rug=${row.creator_prior_rug_count ?? "N/A"} | ${row.status}`,
        );
      } catch (error) {
        console.log(`⚠️ Risk ölçümü başarısız (${tokenAddress}):`, error.message);
        try {
          await saveRiskRow({
            chain_id: "solana",
            token_address: tokenAddress,
            candidate_id: candidateId || null,
            checked_at: new Date().toISOString(),
            status: "ERROR",
            error_message: error.message,
          });
        } catch (saveError) {
          console.log("⚠️ Risk hata kaydı yazılamadı:", saveError.message);
        }
      } finally {
        queuedTokens.delete(tokenAddress);
      }
    }
  } finally {
    queueRunning = false;
  }
}

/**
 * Tokenı ölçüm kuyruğuna ekler; taramayı bekletmez. Kuyruk tek tek işlenir
 * ki Helius'a ani yük binmesin.
 */
function enqueueTokenRisk({ chainId, tokenAddress, candidateId = null }) {
  if (chainId !== "solana" || !tokenAddress) return;
  if (queuedTokens.has(tokenAddress)) return;

  if (queue.length >= MAX_QUEUE_LENGTH) {
    console.log(`⚠️ Risk kuyruğu dolu (${MAX_QUEUE_LENGTH}); ${tokenAddress} atlandı.`);
    return;
  }

  queuedTokens.add(tokenAddress);
  queue.push({ tokenAddress, candidateId });
  void processQueue();
}

module.exports = {
  enqueueTokenRisk,
  measureTokenRisk,
  findCreationSignatures,
  getParsedTransaction,
  feePayer,
};
