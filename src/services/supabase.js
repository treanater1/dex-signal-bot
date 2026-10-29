const { createClient } = require("@supabase/supabase-js");

// Backend bot RLS'i aşabilen secret/service-role anahtarı kullanır. Publishable
// anahtar yalnızca frontend içindir ve RLS korumalı strategy tablolarına yazamaz.
const supabaseKey =
  process.env.SUPABASE_SECRET_KEY ||
  process.env.SUPABASE_SERVICE_ROLE_KEY ||
  process.env.SUPABASE_KEY;

const supabase = createClient(
  process.env.SUPABASE_URL,
  supabaseKey,
);

const ADDRESS_DUPLICATE_CACHE_MS = 5 * 60 * 1000;
const IDENTITY_DUPLICATE_CACHE_MS = 5 * 60 * 1000;
const RECENT_SIGNAL_CACHE_MS = 24 * 60 * 60 * 1000;
const addressDuplicateCache = new Map();
const identityDuplicateCache = new Map();

function cacheEntry(value, ttl) {
  return { value, expiresAt: Date.now() + ttl };
}

function getCached(cache, key) {
  const entry = cache.get(key);
  if (!entry) return undefined;
  if (entry.expiresAt <= Date.now()) {
    cache.delete(key);
    return undefined;
  }
  return entry.value;
}

function addressCacheKey(chainId, tokenAddress) {
  return `${String(chainId || "").toLowerCase()}:${String(tokenAddress || "").toLowerCase()}`;
}

function identityCacheKey(tokenName, tokenSymbol) {
  return `${String(tokenName || "").toLowerCase()}:${String(tokenSymbol || "").toLowerCase()}`;
}

async function saveSignal(signal) {
  const { data, error } = await supabase
    .from("signals")
    .upsert(signal, {
      onConflict: "chain_id,token_address,event_type,payment_timestamp",
      ignoreDuplicates: true,
    })
    .select()
    .maybeSingle();

  if (error) {
    throw new Error(`Supabase error: ${error.message}`);
  }

  if (data) {
    addressDuplicateCache.set(
      addressCacheKey(signal.chain_id, signal.token_address),
      cacheEntry(data, RECENT_SIGNAL_CACHE_MS),
    );
    identityDuplicateCache.set(
      identityCacheKey(signal.token_name, signal.token_symbol),
      cacheEntry(data, RECENT_SIGNAL_CACHE_MS),
    );
  }

  return data;
}

// Aynı token son 24 saatte yeniden görünürse ikinci sinyal oluşturmuyoruz.
// 24 saatten eski kayıtlar yeni bir profil ödemesini engellemez.
async function findExistingSignalByToken({ chainId, tokenAddress }) {
  if (!chainId || !tokenAddress) {
    return null;
  }

  const cacheKey = addressCacheKey(chainId, tokenAddress);
  const cached = getCached(addressDuplicateCache, cacheKey);
  if (cached !== undefined) return cached;

  const since = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();

  const { data, error } = await supabase
    .from("signals")
    .select("id, token_address, token_symbol, detected_at, created_at")
    .eq("chain_id", chainId)
    .ilike("token_address", tokenAddress)
    .gte("detected_at", since)
    .order("detected_at", { ascending: true })
    .limit(1)
    .maybeSingle();

  if (error) {
    throw new Error(`Token duplicate check error: ${error.message}`);
  }

  const result = data || null;
  addressDuplicateCache.set(
    cacheKey,
    cacheEntry(result, result ? RECENT_SIGNAL_CACHE_MS : ADDRESS_DUPLICATE_CACHE_MS),
  );
  return result;
}

// Son 24 saatte aynı token name + symbol ile
// farklı bir token signal almış mı?
async function hasRecentDuplicateToken({
  tokenName,
  tokenSymbol,
  tokenAddress,
}) {
  if (!tokenName && !tokenSymbol) {
    return false;
  }

  const cacheKey = identityCacheKey(tokenName, tokenSymbol);
  const cached = getCached(identityDuplicateCache, cacheKey);
  if (cached !== undefined) {
    return cached && cached.token_address !== tokenAddress ? cached : false;
  }

  const since = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();

  let query = supabase
    .from("signals")
    .select("id, token_address, token_name, token_symbol, created_at")
    .gte("created_at", since);

  // Name varsa name + symbol birlikte kontrol ediyoruz.
  if (tokenName) {
    query = query.eq("token_name", tokenName);
  }

  if (tokenSymbol) {
    query = query.eq("token_symbol", tokenSymbol);
  }

  const { data, error } = await query;

  if (error) {
    throw new Error(`Duplicate token check error: ${error.message}`);
  }

  // Aynı adres ise duplicate sayma.
  const duplicate = (data || []).find(
    (signal) => signal.token_address !== tokenAddress
  );

  const result = duplicate || null;
  identityDuplicateCache.set(
    cacheKey,
    cacheEntry(result, result ? RECENT_SIGNAL_CACHE_MS : IDENTITY_DUPLICATE_CACHE_MS),
  );
  return result;
}

module.exports = {
  supabase,
  saveSignal,
  findExistingSignalByToken,
  hasRecentDuplicateToken,
};
