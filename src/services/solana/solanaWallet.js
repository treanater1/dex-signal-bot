const {
  Connection,
  Keypair,
  PublicKey,
  LAMPORTS_PER_SOL,
} = require("@solana/web3.js");

const bs58Module = require("bs58");

const bs58 = bs58Module.default || bs58Module;

const decodeBase58 =
  bs58.decode || bs58Module.decode || bs58Module.default?.decode;
// ==========================================
// CONFIG
// ==========================================

const SOLANA_RPC_URL = process.env.SOLANA_RPC_URL;
const SOLANA_PRIVATE_KEY = process.env.SOLANA_PRIVATE_KEY;

if (!SOLANA_RPC_URL) {
  throw new Error("SOLANA_RPC_URL bulunamadı.");
}

if (!SOLANA_PRIVATE_KEY) {
  throw new Error("SOLANA_PRIVATE_KEY bulunamadı.");
}

// ==========================================
// CONNECTION
// ==========================================

const connection = new Connection(SOLANA_RPC_URL, "confirmed");

// ==========================================
// WALLET
// ==========================================

function createSolanaWallet() {
  try {
    const decoded = decodeBase58(SOLANA_PRIVATE_KEY.trim());

    if (decoded.length !== 64) {
      throw new Error(
        `Private key 64 byte olmalı. Gelen: ${decoded.length} byte.`,
      );
    }

    return Keypair.fromSecretKey(decoded);
  } catch (error) {
    throw new Error(`Solana private key oluşturulamadı: ${error.message}`);
  }
}

const wallet = createSolanaWallet();

// ==========================================
// WALLET ADDRESS
// ==========================================

const walletAddress = wallet.publicKey.toBase58();

// ==========================================
// SOL BALANCE
// ==========================================

async function getSolBalance() {
  const balanceLamports = await connection.getBalance(wallet.publicKey);

  return {
    lamports: balanceLamports,
    sol: balanceLamports / LAMPORTS_PER_SOL,
  };
}

// ==========================================
// PUBLIC KEY HELPER
// ==========================================

function getPublicKey(address) {
  try {
    return new PublicKey(address);
  } catch (error) {
    throw new Error(`Geçersiz Solana adresi: ${address}`);
  }
}

// ==========================================
// EXPORTS
// ==========================================

async function testSolanaWallet() {
  try {
    console.log("");
    console.log("================================");
    console.log("🟣 SOLANA WALLET TEST");
    console.log("================================");

    console.log("Wallet:", walletAddress);

    const balance = await getSolBalance();

    console.log(
      `SOL Balance: ${balance.sol.toFixed(6)} SOL`,
    );

    console.log("✅ Solana wallet bağlantısı başarılı.");

    return {
      success: true,
      walletAddress,
      balance: balance.sol,
    };
  } catch (error) {
    console.log(
      "❌ Solana wallet test başarısız:",
      error.message,
    );

    return {
      success: false,
      error: error.message,
    };
  }
}

module.exports = {
  connection,
  wallet,
  walletAddress,
  getSolBalance,
  getPublicKey,
  LAMPORTS_PER_SOL,
  testSolanaWallet,
};