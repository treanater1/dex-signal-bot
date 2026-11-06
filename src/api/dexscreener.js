const BASE_URL = "https://api.dexscreener.com";

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function fetchWithRetry(url, options = {}, retries = 3) {
  let lastError;

  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const response = await fetch(url, options);

      if (response.ok) {
        return response;
      }

      if (response.status === 429) {
        if (attempt === retries) {
          throw new Error(
            `Dexscreener API error: 429 Too Many Requests`
          );
        }

        const waitTime = 3000 * Math.pow(2, attempt);

        console.log(
          `⏳ Dexscreener 429 → ${waitTime / 1000}s bekleniyor...`
        );

        await wait(waitTime);

        continue;
      }

      throw new Error(
        `Dexscreener API error: ${response.status} ${response.statusText}`
      );
    } catch (error) {
      lastError = error;

      if (attempt === retries) {
        throw lastError;
      }

      const waitTime = 2000 * Math.pow(2, attempt);

      console.log(
        `⚠️ Dexscreener request hatası → ${waitTime / 1000}s sonra tekrar deneniyor...`
      );

      await wait(waitTime);
    }
  }

  throw lastError;
}

async function getLatestTokenProfiles() {
  const response = await fetchWithRetry(
    `${BASE_URL}/token-profiles/latest/v1`
  );

  return response.json();
}

async function getPaidOrders(chainId, tokenAddress) {
  const response = await fetchWithRetry(
    `${BASE_URL}/orders/v1/${chainId}/${tokenAddress}`
  );

  return response.json();
}

async function getTokenPairs(chainId, tokenAddress) {
  const response = await fetchWithRetry(
    `${BASE_URL}/tokens/v1/${chainId}/${tokenAddress}`
  );

  return response.json();
}

function addressesMatch(chainId, left, right) {
  if (!left || !right) return false;
  return chainId === "solana"
    ? left === right
    : String(left).toLowerCase() === String(right).toLowerCase();
}

// Bir tokenin birden fazla pool/pair'i olabilir. İlk sıradaki pair yerine
// tokenin base token olduğu en likit pair'i kullanırız. Toplu sorgularda liste
// başka tokenların pair'lerini de içerir; bu yüzden tokenı içermeyen pair seçilmez.
function selectBestPair(pairs, chainId, tokenAddress) {
  if (!Array.isArray(pairs) || pairs.length === 0) return null;

  const baseTokenPairs = pairs.filter((pair) =>
    addressesMatch(chainId, pair.baseToken?.address, tokenAddress),
  );
  const candidates = baseTokenPairs.length > 0
    ? baseTokenPairs
    : pairs.filter((pair) =>
        addressesMatch(chainId, pair.quoteToken?.address, tokenAddress),
      );

  return candidates.reduce((best, pair) => {
    const bestLiquidity = Number(best?.liquidity?.usd) || 0;
    const pairLiquidity = Number(pair?.liquidity?.usd) || 0;
    return pairLiquidity > bestLiquidity ? pair : best;
  }, null);
}

// Birden fazla tokenı tek request ile getirir
async function getTokenPairsBatch(chainId, tokenAddresses) {
  if (!tokenAddresses || tokenAddresses.length === 0) {
    return [];
  }

  const addresses = tokenAddresses.join(",");

  const response = await fetchWithRetry(
    `${BASE_URL}/tokens/v1/${chainId}/${addresses}`
  );

  return response.json();
}

module.exports = {
  getLatestTokenProfiles,
  getPaidOrders,
  getTokenPairs,
  getTokenPairsBatch,
  selectBestPair,
};
