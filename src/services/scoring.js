function getChainScore(chainId) {
  if (chainId === "robinhood") {
    return 15;
  }

  if (chainId === "solana") {
    return 5;
  }

  return 0;
}

function getPairAgeScore(pairAgeMinutes) {
  if (pairAgeMinutes === null || pairAgeMinutes === undefined) {
    return 0;
  }

  if (pairAgeMinutes < 5) {
    return 3;
  }

  if (pairAgeMinutes < 15) {
    return 7;
  }

  if (pairAgeMinutes < 30) {
    return 13;
  }

  if (pairAgeMinutes < 60) {
    return 20;
  }

  if (pairAgeMinutes < 120) {
    return 25;
  }

  if (pairAgeMinutes < 360) {
    return 23;
  }

  return 18;
}

function getLiquidityScore(liquidity) {
  if (liquidity === null || liquidity === undefined) {
    return 0;
  }

  if (liquidity < 10_000) {
    return 0;
  }

  if (liquidity < 20_000) {
    return 7;
  }

  if (liquidity < 35_000) {
    return 14;
  }

  if (liquidity < 50_000) {
    return 22;
  }

  if (liquidity < 100_000) {
    return 25;
  }

  return 22;
}

function getMarketCapScore(marketCap) {
  if (marketCap === null || marketCap === undefined) {
    return 0;
  }

  if (marketCap < 25_000) {
    return 4;
  }

  if (marketCap < 50_000) {
    return 7;
  }

  if (marketCap < 100_000) {
    return 11;
  }

  if (marketCap < 150_000) {
    return 12;
  }

  if (marketCap < 300_000) {
    return 15;
  }

  if (marketCap < 500_000) {
    return 11;
  }

  return 6;
}

function getVolume5mScore(volume) {
  if (volume === null || volume === undefined) {
    return 0;
  }

  if (volume < 20_000) {
    return -5;
  }

  if (volume < 30_000) {
    return 5;
  }

  if (volume < 50_000) {
    return 8;
  }

  if (volume < 70_000) {
    return 10;
  }

  return 7;
}

function getVolume1hScore(volume) {
  if (volume === null || volume === undefined) {
    return 0;
  }

  if (volume < 20_000) {
    return 8;
  }

  if (volume < 50_000) {
    return 10;
  }

  if (volume < 100_000) {
    return 8;
  }

  if (volume < 200_000) {
    return 5;
  }

  return -2;
}

function calculateScore({
  chainId,
  pairAgeMinutes,
  marketCap,
  liquidity,
  volume5m,
  volume1h,
}) {
  const chainScore = getChainScore(chainId);

  const pairAgeScore = getPairAgeScore(pairAgeMinutes);

  const liquidityScore = getLiquidityScore(liquidity);

  const marketCapScore = getMarketCapScore(marketCap);

  const volume5mScore = getVolume5mScore(volume5m);

  const volume1hScore = getVolume1hScore(volume1h);

  const totalScore =
    chainScore +
    pairAgeScore +
    liquidityScore +
    marketCapScore +
    volume5mScore +
    volume1hScore;

  return {
    score: totalScore,
    chain_score: chainScore,
    pair_age_score: pairAgeScore,
    liquidity_score: liquidityScore,
    market_cap_score: marketCapScore,
    volume_5m_score: volume5mScore,
    volume_1h_score: volume1hScore,
  };
}

module.exports = {
  calculateScore,
};