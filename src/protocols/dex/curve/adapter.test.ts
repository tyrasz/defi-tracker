import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { PublicClient } from 'viem';
import { CurveAdapter } from './adapter';
import { CURVE_ADDRESSES, CURVE_POPULAR_POOLS } from './addresses';

const USER = '0x742d35Cc6634C0532925a3b844Bc9e7595f0bEb' as const;
const mainnetPools = CURVE_POPULAR_POOLS[1]!;
const arbPool = CURVE_POPULAR_POOLS[42161]![0];

/** balances keyed by contract address (LP token or gauge). */
function setup(client: PublicClient, balances: Record<string, bigint | Error> = {}) {
  vi.mocked(client.readContract).mockImplementation((async (req: any) => {
    if (req.functionName !== 'balanceOf') throw new Error('unmocked');
    const b = balances[req.address] ?? 0n;
    if (b instanceof Error) throw b;
    return b;
  }) as any);
}

describe('CurveAdapter', () => {
  let adapter: CurveAdapter;
  let client: PublicClient;

  beforeEach(() => {
    adapter = new CurveAdapter();
    client = { readContract: vi.fn() } as any;
  });

  describe('protocol configuration', () => {
    it('has correct metadata', () => {
      expect(adapter.protocol.id).toBe('curve');
      expect(adapter.protocol.name).toBe('Curve Finance');
      expect(adapter.protocol.category).toBe('dex');
      expect(adapter.protocol.website).toBe('https://curve.fi');
    });

    it('supports Ethereum, Arbitrum and Optimism', () => {
      expect(adapter.supportedChains).toEqual([1, 42161, 10]);
    });
  });

  describe('hasPositions', () => {
    it('is true with an LP balance', async () => {
      setup(client, { [mainnetPools[0].lpToken]: 1n });
      expect(await adapter.hasPositions(client, USER, 1)).toBe(true);
    });

    it('is true with only a gauge balance', async () => {
      setup(client, { [mainnetPools[1].gauge!]: 1n });
      expect(await adapter.hasPositions(client, USER, 1)).toBe(true);
    });

    it('is false with no balances', async () => {
      setup(client);
      expect(await adapter.hasPositions(client, USER, 1)).toBe(false);
    });

    it('does not query a gauge for pools without one (Arbitrum)', async () => {
      setup(client, { [arbPool.lpToken]: 1n });
      expect(await adapter.hasPositions(client, USER, 42161)).toBe(true);
      expect(client.readContract).toHaveBeenCalledTimes(1);
    });

    it('queries both LP and gauge for pools with a gauge', async () => {
      setup(client);
      await adapter.hasPositions(client, USER, 1);
      // 3 pools x (LP + gauge)
      expect(client.readContract).toHaveBeenCalledTimes(mainnetPools.length * 2);
    });

    it('skips a failing pool and continues', async () => {
      setup(client, {
        [mainnetPools[0].lpToken]: new Error('RPC'),
        [mainnetPools[2].lpToken]: 5n,
      });
      expect(await adapter.hasPositions(client, USER, 1)).toBe(true);
    });

    it('is false for chains with no configured pools (Optimism)', async () => {
      expect(await adapter.hasPositions(client, USER, 10)).toBe(false);
      expect(client.readContract).not.toHaveBeenCalled();
    });

    it('is false for unsupported chains', async () => {
      expect(await adapter.hasPositions(client, USER, 8453 as any)).toBe(false);
    });
  });

  describe('getPositions', () => {
    it('returns [] for chains with no configured pools', async () => {
      expect(await adapter.getPositions(client, USER, 10)).toEqual([]);
      expect(await adapter.getPositions(client, USER, 8453 as any)).toEqual([]);
    });

    it('returns [] with no balances', async () => {
      setup(client);
      expect(await adapter.getPositions(client, USER, 1)).toEqual([]);
    });

    it('builds an unstaked liquidity position', async () => {
      const pool = mainnetPools[0];
      setup(client, { [pool.lpToken]: 3n * 10n ** 18n });
      const [p] = await adapter.getPositions(client, USER, 1);

      expect(p.id).toBe(`curve-lp-1-${pool.lpToken}`);
      expect(p.type).toBe('liquidity');
      expect(p.tokens[0]).toMatchObject({
        address: pool.lpToken,
        symbol: '3Crv',
        decimals: 18,
        balanceFormatted: '3',
      });
      expect(p.metadata).toEqual({ poolName: pool.name, staked: false });
    });

    it('builds a staked gauge position against the LP token address', async () => {
      const pool = mainnetPools[1];
      setup(client, { [pool.gauge!]: 2n * 10n ** 18n });
      const [p] = await adapter.getPositions(client, USER, 1);

      expect(p.id).toBe(`curve-gauge-1-${pool.gauge}`);
      expect(p.type).toBe('stake');
      expect(p.tokens[0].address).toBe(pool.lpToken);
      expect(p.tokens[0].symbol).toBe('steCRV');
      expect(p.metadata).toEqual({ poolName: pool.name, gauge: pool.gauge, staked: true });
    });

    it('returns both LP and gauge positions for the same pool', async () => {
      const pool = mainnetPools[0];
      setup(client, { [pool.lpToken]: 1n, [pool.gauge!]: 2n });
      const result = await adapter.getPositions(client, USER, 1);

      expect(result.map((p) => p.type)).toEqual(['liquidity', 'stake']);
      expect(result[0].tokens[0].balance).toBe(1n);
      expect(result[1].tokens[0].balance).toBe(2n);
    });

    it('handles several pools at once', async () => {
      setup(client, {
        [mainnetPools[0].lpToken]: 1n,
        [mainnetPools[2].gauge!]: 1n,
      });
      const result = await adapter.getPositions(client, USER, 1);
      expect(result).toHaveLength(2);
    });

    it('works on Arbitrum (no gauge)', async () => {
      setup(client, { [arbPool.lpToken]: 1n });
      const result = await adapter.getPositions(client, USER, 42161);

      expect(result).toHaveLength(1);
      expect(result[0].chainId).toBe(42161);
      expect(result[0].tokens[0].symbol).toBe('2CRV');
    });

    it('isolates per-pool errors and keeps other pools', async () => {
      const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
      setup(client, {
        [mainnetPools[0].lpToken]: new Error('RPC'),
        [mainnetPools[1].lpToken]: 1n,
      });

      const result = await adapter.getPositions(client, USER, 1);
      expect(result).toHaveLength(1);
      expect(result[0].tokens[0].symbol).toBe('steCRV');
      expect(spy).toHaveBeenCalledTimes(1);
      spy.mockRestore();
    });

    it('drops the gauge position if only the gauge read fails', async () => {
      const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
      const pool = mainnetPools[0];
      setup(client, { [pool.lpToken]: 1n, [pool.gauge!]: new Error('RPC') });

      const result = await adapter.getPositions(client, USER, 1);
      // LP position was pushed before the gauge read threw
      expect(result.filter((p) => p.id.includes(pool.lpToken))).toHaveLength(1);
      expect(result.some((p) => p.type === 'stake' && p.metadata?.gauge === pool.gauge)).toBe(false);
      spy.mockRestore();
    });
  });

  describe('getYieldRates', () => {
    it('returns [] (yield depends on emissions and fees)', async () => {
      expect(await adapter.getYieldRates(client, 1)).toEqual([]);
    });
  });

  describe('getAddresses', () => {
    it('returns the registry config for supported chains', () => {
      expect((adapter as any).getAddresses(1)).toEqual(CURVE_ADDRESSES[1]);
      expect((adapter as any).getAddresses(42161)).toEqual(CURVE_ADDRESSES[42161]);
      expect((adapter as any).getAddresses(10)).toEqual(CURVE_ADDRESSES[10]);
    });

    it('returns null for unsupported chains', () => {
      expect((adapter as any).getAddresses(8453)).toBeNull();
    });
  });
});
