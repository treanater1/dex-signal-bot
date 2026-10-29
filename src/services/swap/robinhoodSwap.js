const { ethers } = require("ethers");
const { provider } = require("../wallet");

const ZEROEX_API_URL = "https://api.0x.org/swap/allowance-holder/quote";

const ERC20_ABI = ["function decimals() view returns (uint8)"];

const ZEROEX_API_KEY = process.env.ZEROEX_API_KEY;

const ROBINHOOD_CHAIN_ID = 4663;

const NATIVE_ETH = "0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE";
const QUOTE_SLIPPAGE_BPS = 300;

if (!ZEROEX_API_KEY) {
  throw new Error("ZEROEX_API_KEY bulunamadı.");
}

// ==========================================
// HELPERS
// ==========================================

async function getTokenDecimals(tokenAddress) {
  const tokenContract = new ethers.Contract(tokenAddress, ERC20_ABI, provider);

  return await tokenContract.decimals();
}

async function requestZeroExQuote({ sellToken, buyToken, sellAmount, taker }) {
  if (!sellToken) {
    throw new Error("sellToken gerekli.");
  }

  if (!buyToken) {
    throw new Error("buyToken gerekli.");
  }

  if (!ethers.isAddress(sellToken)) {
    throw new Error(`Geçersiz sellToken adresi: ${sellToken}`);
  }

  if (!ethers.isAddress(buyToken)) {
    throw new Error(`Geçersiz buyToken adresi: ${buyToken}`);
  }

  if (!taker) {
    throw new Error("taker adresi gerekli.");
  }

  if (!ethers.isAddress(taker)) {
    throw new Error(`Geçersiz taker adresi: ${taker}`);
  }

  if (sellAmount === undefined || sellAmount === null) {
    throw new Error("sellAmount gerekli.");
  }

  const sellAmountString = String(sellAmount);

  if (!sellAmountString || sellAmountString === "0") {
    throw new Error("sellAmount 0'dan büyük olmalı.");
  }

  const params = new URLSearchParams({
    chainId: String(ROBINHOOD_CHAIN_ID),
    sellToken,
    buyToken,
    sellAmount: sellAmountString,
    taker,
    slippageBps: String(QUOTE_SLIPPAGE_BPS),
  });

  const response = await fetch(`${ZEROEX_API_URL}?${params.toString()}`, {
    method: "GET",

    headers: {
      "0x-api-key": ZEROEX_API_KEY,
      "0x-version": "v2",
      "Content-Type": "application/json",
    },
  });

  const data = await response.json();

  if (!response.ok) {
    throw new Error(
      `0x API error (${response.status}): ${
        data?.reason || data?.message || JSON.stringify(data)
      }`,
    );
  }

  return data;
}

// ==========================================
// BUY QUOTE
// ETH → TOKEN
// ==========================================

async function getRobinhoodQuote({ buyToken, sellAmountEth, taker }) {
  if (!buyToken) {
    throw new Error("buyToken gerekli.");
  }

  if (!ethers.isAddress(buyToken)) {
    throw new Error(`Geçersiz buyToken adresi: ${buyToken}`);
  }

  if (!taker) {
    throw new Error("taker adresi gerekli.");
  }

  if (!ethers.isAddress(taker)) {
    throw new Error(`Geçersiz taker adresi: ${taker}`);
  }

  if (
    sellAmountEth === undefined ||
    sellAmountEth === null ||
    Number(sellAmountEth) <= 0
  ) {
    throw new Error("sellAmountEth 0'dan büyük olmalı.");
  }

  const sellAmountWei = ethers.parseEther(String(sellAmountEth)).toString();

  const data = await requestZeroExQuote({
    sellToken: NATIVE_ETH,
    buyToken,
    sellAmount: sellAmountWei,
    taker,
  });

  if (data.liquidityAvailable === false) {
    throw new Error("0x: Bu token için BUY likiditesi bulunamadı.");
  }

  const tokenDecimals = await getTokenDecimals(buyToken);

  const buyAmountFormatted = ethers.formatUnits(data.buyAmount, tokenDecimals);

  console.log("0x Buy Amount:", buyAmountFormatted);

  console.log("Token Decimals:", tokenDecimals);

  return {
    ...data,

    tokenDecimals,

    buyAmountFormatted,
  };
}

// ==========================================
// SELL QUOTE
// TOKEN → ETH
// ==========================================

async function getRobinhoodSellQuote({ tokenAddress, sellAmount, taker }) {
  if (!tokenAddress) {
    throw new Error("tokenAddress gerekli.");
  }

  if (!ethers.isAddress(tokenAddress)) {
    throw new Error(`Geçersiz token adresi: ${tokenAddress}`);
  }

  if (!taker) {
    throw new Error("taker adresi gerekli.");
  }

  if (!ethers.isAddress(taker)) {
    throw new Error(`Geçersiz taker adresi: ${taker}`);
  }

  if (
    sellAmount === undefined ||
    sellAmount === null ||
    String(sellAmount) === "0"
  ) {
    throw new Error("SELL sellAmount geçerli olmalı.");
  }

  const tokenDecimals = await getTokenDecimals(tokenAddress);

  const sellAmountBaseUnits = ethers
    .parseUnits(String(sellAmount), tokenDecimals)
    .toString();

  const data = await requestZeroExQuote({
    sellToken: tokenAddress,
    buyToken: NATIVE_ETH,
    sellAmount: sellAmountBaseUnits,
    taker,
  });

  if (data.liquidityAvailable === false) {
    throw new Error("0x: Bu token için SELL likiditesi bulunamadı.");
  }

  const sellAmountFormatted = ethers.formatUnits(
    sellAmountBaseUnits,
    tokenDecimals,
  );

  const ethAmountFormatted = ethers.formatEther(data.buyAmount);

  console.log("0x Sell Amount:", sellAmountFormatted);

  console.log("0x Expected ETH:", ethAmountFormatted);

  return {
    ...data,

    tokenDecimals,

    sellAmountBaseUnits,

    sellAmountFormatted,

    ethAmountFormatted,
  };
}

module.exports = {
  getRobinhoodQuote,
  getRobinhoodSellQuote,

  NATIVE_ETH,
  ROBINHOOD_CHAIN_ID,
};
