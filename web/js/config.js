// Fill CONTRACT_ADDRESS after deploying (the deploy page shows it).
export const CONFIG = {
  CONTRACT_ADDRESS: "0xC4DcFF931d56437bd9C8E900FA01E70e2da7B562",
  CHAIN_ID: 11155111,
  CHAIN_ID_HEX: "0xaa36a7",
  // Public Sepolia RPC used for reads, the session wallet and the relayer SDK.
  RPC_URL: "https://ethereum-sepolia-rpc.publicnode.com",
  // How much Sepolia ETH the "Fund session wallet" button sends from MetaMask.
  SESSION_FUND_ETH: "0.03",
  EXPLORER: "https://sepolia.etherscan.io",
};

// Allow ?contract=0x... in the URL for testing a fresh deployment without editing this file.
const fromUrl = new URLSearchParams(location.search).get("contract");
if (fromUrl && /^0x[0-9a-fA-F]{40}$/.test(fromUrl)) CONFIG.CONTRACT_ADDRESS = fromUrl;
