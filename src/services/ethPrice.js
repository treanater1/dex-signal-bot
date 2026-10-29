const ETH_PRICE_URL =
  "https://api.coingecko.com/api/v3/simple/price?ids=ethereum&vs_currencies=usd";

async function getEthUsdPrice() {
  const response = await fetch(ETH_PRICE_URL);

  const data = await response.json();

  if (!response.ok) {
    throw new Error(
      `ETH fiyat API hatası (${response.status}): ${
        data?.error || JSON.stringify(data)
      }`,
    );
  }

  const price = Number(data?.ethereum?.usd);

  if (!Number.isFinite(price) || price <= 0) {
    throw new Error(
      "ETH/USD fiyatı geçersiz.",
    );
  }

  return price;
}

async function usdToEth(usdAmount) {
  const usd = Number(usdAmount);

  if (!Number.isFinite(usd) || usd <= 0) {
    throw new Error(
      "USD miktarı geçersiz.",
    );
  }

  const ethUsdPrice = await getEthUsdPrice();

  const ethAmount = usd / ethUsdPrice;

  if (!Number.isFinite(ethAmount) || ethAmount <= 0) {
    throw new Error(
      "USD → ETH dönüşümü başarısız.",
    );
  }

  return {
    usdAmount: usd,
    ethUsdPrice,
    ethAmount,
  };
}

module.exports = {
  getEthUsdPrice,
  usdToEth,
};