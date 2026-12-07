import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { PublicClient } from 'viem';
import { YearnV3Adapter } from './adapter';
import { YEARN_V3_VAULTS } from './addresses';

const USER = '0x742d35Cc6634C0532925a3b844Bc9e7595f0bEb' as const;

type Handler = (args: any) => any;

/** Mock readContract keyed by functionName (and optionally by vault address). */
function mockReads(client: PublicClient, handlers: Record<string, Handler>) {
  vi.mocked(client.readContract).mockImplementation((async (req: any) => {
    const h = handlers[req.functionName];
    if (!h) throw new Error(`unmocked ${req.functionName}`);
    return h(req);
  }) as any);
}

describe('YearnV3Adapter', () => {
  let adapter: YearnV3Adapter;
  let client: PublicClient;

  beforeEach(() => {
    adapter = new YearnV3Adapter();
    client = { readContract: vi.fn() } as any;
  });

  describe('protocol configuration', () => {
    it('has correct metadata', () => {
      expect(adapter.protocol.id).toBe('yearn-v3');
      expect(adapter.protocol.name).toBe('Yearn V3');
      expect(adapter.protocol.category).toBe('yield-aggregator');
      expect(adapter.protocol.website).toBe('https://yearn.fi');
    });

    it('supports Ethereum and Arbitrum', () => {
      expect(adapter.supportedChains).toEqual([1, 42161]);
    });
  });

  describe('hasPositions', () => {
    it('returns true when any vault has balance', async () => {
      const target = YEARN_V3_VAULTS[1]![1].vault;
      mockReads(client, {
        balanceOf: (r) => (r.address === target ? 5n : 0n),
      });
      expect(await adapter.hasPositions(client, USER, 1)).toBe(true);
    });

    it('returns false when all balances are zero', async () => {
      mockReads(client, { balanceOf: () => 0n });
      expect(await adapter.hasPositions(client, USER, 1)).toBe(false);
      expect(client.readContract).toHaveBeenCalledTimes(YEARN_V3_VAULTS[1]!.length);
    });

    it('stops checking after the first vault with a balance', async () => {
      mockReads(client, { balanceOf: () => 1n });
      expect(await adapter.hasPositions(client, USER, 1)).toBe(true);
      expect(client.readContract).toHaveBeenCalledTimes(1);
    });

    it('skips vaults that throw and continues', async () => {
      let n = 0;
      mockReads(client, {
        balanceOf: () => {
          if (n++ === 0) throw new Error('RPC');
          return 1n;
        },
      });
      expect(await adapter.hasPositions(client, USER, 1)).toBe(true);
    });

    it('returns false when every vault throws', async () => {
      mockReads(client, {
        balanceOf: () => {
          throw new Error('RPC');
        },
      });
      expect(await adapter.hasPositions(client, USER, 1)).toBe(false);
    });

    it('returns false for unsupported chains without calling the RPC', async () => {
      expect(await adapter.hasPositions(client, USER, 8453 as any)).toBe(false);
      expect(client.readContract).not.toHaveBeenCalled();
    });
  });

  describe('getPositions', () => {
    it('returns [] for unsupported chains', async () => {
      expect(await adapter.getPositions(client, USER, 8453 as any)).toEqual([]);
    });

    it('returns [] when no vault has a balance', async () => {
      mockReads(client, { balanceOf: () => 0n });
      expect(await adapter.getPositions(client, USER, 1)).toEqual([]);
    });

    it('builds a vault position using convertToAssets', async () => {
      const vault = YEARN_V3_VAULTS[1]![0];
      mockReads(client, {
        balanceOf: (r) => (r.address === vault.vault ? 1_000_000n : 0n),
        convertToAssets: () => 1_050_000n,
        decimals: () => 6,
      });

      const result = await adapter.getPositions(client, USER, 1);

      expect(result).toHaveLength(1);
      const p = result[0];
      expect(p.id).toBe(`yearn-v3-1-${vault.vault}`);
      expect(p.type).toBe('vault');
      expect(p.tokens[0].symbol).toBe('USDC');
      expect(p.tokens[0].address).toBe(vault.asset);
      expect(p.tokens[0].balance).toBe(1_050_000n);
      expect(p.tokens[0].balanceFormatted).toBe('1.05');
      expect(p.yield).toEqual({ apy: vault.estimatedApy, apr: vault.estimatedApy });
      expect(p.metadata).toMatchObject({
        vaultName: vault.name,
        vaultAddress: vault.vault,
        shares: '1',
      });
    });

    it('falls back to 1:1 when convertToAssets fails', async () => {
      const vault = YEARN_V3_VAULTS[1]![0];
      mockReads(client, {
        balanceOf: (r) => (r.address === vault.vault ? 2_000_000n : 0n),
        convertToAssets: () => {
          throw new Error('revert');
        },
        decimals: () => 6,
      });

      const [p] = await adapter.getPositions(client, USER, 1);
      expect(p.tokens[0].balance).toBe(2_000_000n);
      expect(p.tokens[0].balanceFormatted).toBe('2');
    });

    it('defaults decimals to 18 when decimals() fails', async () => {
      const vault = YEARN_V3_VAULTS[1]![2]; // WETH
      mockReads(client, {
        balanceOf: (r) => (r.address === vault.vault ? 10n ** 18n : 0n),
        convertToAssets: () => 2n * 10n ** 18n,
        decimals: () => {
          throw new Error('nope');
        },
      });

      const [p] = await adapter.getPositions(client, USER, 1);
      expect(p.tokens[0].decimals).toBe(18);
      expect(p.tokens[0].balanceFormatted).toBe('2');
    });

    it('returns positions for several vaults', async () => {
      mockReads(client, {
        balanceOf: () => 10n ** 6n,
        convertToAssets: (r) => r.args[0],
        decimals: () => 6,
      });

      const result = await adapter.getPositions(client, USER, 1);
      expect(result).toHaveLength(YEARN_V3_VAULTS[1]!.length);
    });

    it('works on Arbitrum', async () => {
      mockReads(client, {
        balanceOf: () => 5_000_000n,
        convertToAssets: (r) => r.args[0],
        decimals: () => 6,
      });

      const result = await adapter.getPositions(client, USER, 42161);
      expect(result).toHaveLength(1);
      expect(result[0].chainId).toBe(42161);
    });

    it('omits yield when the vault has no estimatedApy', async () => {
      const original = YEARN_V3_VAULTS[42161]![0].estimatedApy;
      YEARN_V3_VAULTS[42161]![0].estimatedApy = undefined;
      try {
        mockReads(client, {
          balanceOf: () => 1n,
          convertToAssets: (r) => r.args[0],
          decimals: () => 6,
        });
        const [p] = await adapter.getPositions(client, USER, 42161);
        expect(p.yield).toBeUndefined();
      } finally {
        YEARN_V3_VAULTS[42161]![0].estimatedApy = original;
      }
    });

    it('isolates per-vault errors and keeps the others', async () => {
      const first = YEARN_V3_VAULTS[1]![0].vault;
      mockReads(client, {
        balanceOf: (r) => {
          if (r.address === first) throw new Error('RPC');
          return 10n ** 6n;
        },
        convertToAssets: (r) => r.args[0],
        decimals: () => 6,
      });

      const result = await adapter.getPositions(client, USER, 1);
      expect(result).toHaveLength(YEARN_V3_VAULTS[1]!.length - 1);
      expect(result.every((p) => !p.id.includes(first))).toBe(true);
    });
  });

  describe('getYieldRates', () => {
    it('returns a rate per vault with an estimatedApy', async () => {
      const rates = await adapter.getYieldRates(client, 1);
      expect(rates).toHaveLength(YEARN_V3_VAULTS[1]!.length);
      expect(rates[0]).toEqual({
        protocol: 'yearn-v3',
        chainId: 1,
        asset: YEARN_V3_VAULTS[1]![0].asset,
        assetSymbol: 'USDC',
        type: 'vault',
        apy: 0.045,
        apr: 0.045,
      });
    });

    it('filters out vaults without an estimatedApy', async () => {
      const original = YEARN_V3_VAULTS[1]![1].estimatedApy;
      YEARN_V3_VAULTS[1]![1].estimatedApy = undefined;
      try {
        const rates = await adapter.getYieldRates(client, 1);
        expect(rates).toHaveLength(YEARN_V3_VAULTS[1]!.length - 1);
        expect(rates.find((r) => r.assetSymbol === 'DAI')).toBeUndefined();
      } finally {
        YEARN_V3_VAULTS[1]![1].estimatedApy = original;
      }
    });

    it('works on Arbitrum', async () => {
      const rates = await adapter.getYieldRates(client, 42161);
      expect(rates).toHaveLength(1);
      expect(rates[0].apy).toBe(0.05);
    });

    it('returns [] for unsupported chains', async () => {
      expect(await adapter.getYieldRates(client, 8453 as any)).toEqual([]);
    });
  });

  describe('getAddresses', () => {
    it('returns the first vault for supported chains', () => {
      expect((adapter as any).getAddresses(1)).toEqual({
        vault: YEARN_V3_VAULTS[1]![0].vault,
      });
      expect((adapter as any).getAddresses(42161)).toEqual({
        vault: YEARN_V3_VAULTS[42161]![0].vault,
      });
    });

    it('returns null for unsupported chains', () => {
      expect((adapter as any).getAddresses(8453)).toBeNull();
    });

    it('returns null when the chain has an empty vault list', () => {
      const original = YEARN_V3_VAULTS[42161];
      YEARN_V3_VAULTS[42161] = [];
      try {
        expect((adapter as any).getAddresses(42161)).toBeNull();
      } finally {
        YEARN_V3_VAULTS[42161] = original;
      }
    });
  });
});
