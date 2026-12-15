// Wallets: MetaMask (funding, or playing directly) and an optional local "session wallet"
// (a throwaway Sepolia key kept in this browser) so a match needs no wallet popups.
import { BrowserProvider, JsonRpcProvider, Wallet, parseEther, formatEther } from "./vendor/ethers.min.js";
import { CONFIG } from "./config.js";

// Poll for new blocks every second (ethers' default is 4 s), so confirmations are noticed sooner.
const POLL_MS = 1000;

export const readProvider = new JsonRpcProvider(CONFIG.RPC_URL, CONFIG.CHAIN_ID, { staticNetwork: true, pollingInterval: POLL_MS });

export async function connectMetaMask() {
  if (!window.ethereum) throw new Error("No browser wallet found. Install MetaMask (or similar) and reload.");
  await window.ethereum.request({ method: "eth_requestAccounts" });
  const chainId = await window.ethereum.request({ method: "eth_chainId" });
  if (chainId !== CONFIG.CHAIN_ID_HEX) {
    await window.ethereum.request({ method: "wallet_switchEthereumChain", params: [{ chainId: CONFIG.CHAIN_ID_HEX }] });
  }
  const provider = new BrowserProvider(window.ethereum);
  provider.pollingInterval = POLL_MS;
  return provider.getSigner();
}

const SESSION_KEY = "sc-session-wallet";

export function sessionWallet() {
  let pk = localStorage.getItem(SESSION_KEY);
  if (!pk) {
    pk = Wallet.createRandom().privateKey;
    localStorage.setItem(SESSION_KEY, pk);
  }
  return new Wallet(pk, readProvider);
}

export async function balanceOf(address) {
  return formatEther(await readProvider.getBalance(address));
}

export async function fundSession(metamaskSigner, sessionAddress, amountEth = CONFIG.SESSION_FUND_ETH) {
  const tx = await metamaskSigner.sendTransaction({ to: sessionAddress, value: parseEther(amountEth) });
  await tx.wait();
  return tx.hash;
}

/** Send what is left in the session wallet back to the MetaMask address. */
export async function withdrawSession(session, to) {
  const balance = await readProvider.getBalance(session.address);
  const fee = await readProvider.getFeeData();
  const gasPrice = (fee.maxFeePerGas ?? fee.gasPrice ?? 0n) * 2n;
  const cost = 21000n * gasPrice;
  if (balance <= cost) throw new Error("Nothing left to withdraw.");
  const tx = await session.sendTransaction({ to, value: balance - cost, gasLimit: 21000n, maxFeePerGas: gasPrice, maxPriorityFeePerGas: gasPrice / 2n });
  await tx.wait();
  return tx.hash;
}
