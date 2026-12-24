import { beforeEach, describe, expect, it, vi } from "vitest";

const chain = vi.hoisted(() => ({ getSolBalance: vi.fn(), getRawTokenBalance: vi.fn() }));
vi.mock("../src/config.js", () => ({ config: { WALLET_BALANCE_RPC_URL: "https://rpc.example.com" } }));
vi.mock("../src/hedge/jupiter.js", () => ({ USDC_MINT: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v" }));
vi.mock("../src/wallet/balances.js", () => chain);

const { parseAddress, readUserWalletBalance, WalletAddressError, WalletBalanceError } = await import("../src/wallet/userWallet.js");
const address = (n: number) => `So1111111111111111111111111111111111111111${n}`;

describe("a connected wallet's balance", () => {
  beforeEach(() => {
    chain.getSolBalance.mockReset().mockResolvedValue(1.5);
    chain.getRawTokenBalance.mockReset().mockResolvedValue(2_500_000n);
  });

  it("reads SOL and USDC from the mainnet endpoint", async () => {
    expect(await readUserWalletBalance(address(2))).toEqual({ sol: 1.5, usdc: 2.5 });
    expect(chain.getSolBalance.mock.calls[0]![1].rpcEndpoint).toBe("https://rpc.example.com");
  });

  it("refuses anything that isn't an address before going to the network", () => {
    for (const bad of [undefined, 5, "", "hello", "0x52908400098527886E0F7030069857D2E4169EE7", "1".repeat(100), { toString: () => address(2) }]) {
      expect(() => parseAddress(bad)).toThrow(WalletAddressError);
      expect(() => readUserWalletBalance(bad)).toThrow(WalletAddressError);
    }
    expect(chain.getSolBalance).not.toHaveBeenCalled();
  });

  it("asks the network once for repeated reads, then again when the answer is old", async () => {
    await readUserWalletBalance(address(3), 1_000);
    await readUserWalletBalance(address(3), 5_000);
    expect(chain.getSolBalance).toHaveBeenCalledTimes(1);
    await readUserWalletBalance(address(3), 20_000);
    expect(chain.getSolBalance).toHaveBeenCalledTimes(2);
  });

  it("hides the network's own error text and doesn't remember a failure", async () => {
    chain.getSolBalance.mockRejectedValueOnce(new Error("429 from https://rpc.example.com/?api-key=secret"));
    await expect(readUserWalletBalance(address(4), 1_000)).rejects.toThrow(WalletBalanceError);
    chain.getSolBalance.mockRejectedValueOnce(new Error(`failed for ${address(4)}, api-key=secret`));
    const err = await readUserWalletBalance(address(4), 1_001).catch((e: Error) => e);
    expect(err).toBeInstanceOf(WalletBalanceError);
    expect((err as Error).message).not.toMatch(/secret|So111/);
    expect((err as Error).cause).toBeUndefined();
    expect(await readUserWalletBalance(address(4), 1_002)).toEqual({ sol: 1.5, usdc: 2.5 });
  });
});
