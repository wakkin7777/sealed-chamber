// Browser adapter for the Zama relayer SDK (Sepolia).
import { initSDK, createInstance, SepoliaConfig } from "./vendor/relayer-sdk/relayer-sdk-js.js";

const DECRYPT_DAYS = 1;

/**
 * @param {{ rpcUrl: string, signer: import("./vendor/ethers.min.js").Signer, contractAddress: string }} opts
 */
export async function createFhe({ rpcUrl, signer, contractAddress }) {
  await initSDK({
    tfheParams: new URL("./vendor/relayer-sdk/tfhe_bg.wasm", import.meta.url),
    kmsParams: new URL("./vendor/relayer-sdk/kms_lib_bg.wasm", import.meta.url),
  });
  const instance = await createInstance({ ...SepoliaConfig, network: rpcUrl });
  const user = await signer.getAddress();

  // One EIP-712 signature per day lets the player decrypt their own values without more prompts.
  async function decryptAuth() {
    const key = `sc-decrypt-auth:${contractAddress}:${user}`.toLowerCase();
    const cached = JSON.parse(localStorage.getItem(key) || "null");
    const now = Math.floor(Date.now() / 1000);
    if (cached && cached.start + DECRYPT_DAYS * 86400 - 600 > now) return cached;
    const keypair = instance.generateKeypair();
    const eip712 = instance.createEIP712(keypair.publicKey, [contractAddress], now, DECRYPT_DAYS);
    const signature = await signer.signTypedData(
      eip712.domain,
      { UserDecryptRequestVerification: eip712.types.UserDecryptRequestVerification },
      eip712.message,
    );
    const auth = { publicKey: keypair.publicKey, privateKey: keypair.privateKey, signature, start: now };
    localStorage.setItem(key, JSON.stringify(auth));
    return auth;
  }

  return {
    async encryptU8(contract, owner, value) {
      const out = await instance.createEncryptedInput(contract, owner).add8(value).encrypt();
      return { handle: out.handles[0], proof: out.inputProof };
    },
    async publicDecrypt(handles) {
      return instance.publicDecrypt(handles);
    },
    async userDecrypt(handles) {
      const auth = await decryptAuth();
      return instance.userDecrypt(
        handles.map((handle) => ({ handle, contractAddress })),
        auth.privateKey,
        auth.publicKey,
        auth.signature,
        [contractAddress],
        user,
        auth.start,
        DECRYPT_DAYS,
      );
    },
  };
}
