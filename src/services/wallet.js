const { ethers } = require("ethers");

const RPC_URL = process.env.ROBINHOOD_RPC_URL;
const PRIVATE_KEY = process.env.TRADING_PRIVATE_KEY;

if (!RPC_URL) {
  throw new Error("ROBINHOOD_RPC_URL bulunamadı.");
}

if (!PRIVATE_KEY) {
  throw new Error("TRADING_PRIVATE_KEY bulunamadı.");
}

const provider = new ethers.JsonRpcProvider(RPC_URL);

const wallet = new ethers.Wallet(PRIVATE_KEY, provider);

async function getWalletInfo() {
  const address = await wallet.getAddress();
  const balance = await provider.getBalance(address);

  return {
    address,
    balanceWei: balance.toString(),
    balanceEth: ethers.formatEther(balance),
  };
}

module.exports = {
  provider,
  wallet,
  getWalletInfo,
};