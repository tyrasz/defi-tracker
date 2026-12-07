import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { PublicClient } from 'viem';
import { ConvexAdapter } from './adapter';
import { CONVEX_ADDRESSES } from './addresses';

const USER = '0x742d35Cc6634C0532925a3b844Bc9e7595f0bEb' as const;
const cfg = CONVEX_ADDRESSES[1]!;
const LP = (i: number) => `0x${i.toString(16).padStart(40, 'a')}` as const;
const REWARDS = (i: number) => `0x${i.toString(16).padStart(40, 'b')}` as const;

interface Scenario {
  stakedCvx?: bigint;
  lockedCvx?: bigint;
  earnedCvx?: bigint;
  poolLength?: number;
  /** balance per pool id, keyed by rewards address */
  poolBalances?: Record<number, bigint>;
  shutdown?: number[];
  failingPools?: number[];
  symbols?: Record<number, string | null>;
  poolEarned?: bigint;
}

/** Router-style mock of every contract the adapter touches. */
function setup(client: PublicClient, s: Scenario = {}) {
  const rewardsToPool = new Map<string, number>();
  for (let i = 0; i < 50; i++) rewardsToPool.set(REWARDS(i), i);

  vi.mocked(client.readContract).mockImplementation((async (req: any) => {
    const { address, functionName, args } = req;

    if (address === cfg.cvxRewardPool) {
      if (functionName === 'balanceOf') return s.stakedCvx ?? 0n;
      if (functionName === 'earned') return s.earnedCvx ?? 0n;
    }
    if (address === cfg.cvxLockerV2 && functionName === 'lockedBalanceOf') {
      return s.lockedCvx ?? 0n;
    }
    if (address === cfg.booster) {
      if (functionName === 'poolLength') return BigInt(s.poolLength ?? 0);
      if (functionName === 'poolInfo') {
        const id = Number(args[0]);
        if (s.failingPools?.includes(id)) throw new Error('poolInfo failed');
        return [LP(id), '0x0', '0x0', REWARDS(id), '0x0', s.shutdown?.includes(id) ?? false];
      }
    }
    if (rewardsToPool.has(address)) {
      const id = rewardsToPool.get(address)!;
      if (functionName === 'balanceOf') return s.poolBalances?.[id] ?? 0n;
      if (functionName === 'earned') return s.poolEarned ?? 0n;
    }
    if (functionName === 'symbol') {
      const id = [...Array(50).keys()].find((i) => LP(i) === address);
      const sym = id !== undefined ? s.symbols?.[id] : undefined;
      if (sym === null) throw new Error('no symbol');
      return sym ?? 'cvxLP';
    }
    throw new Error(`unmocked ${functionName} @ ${address}`);
  }) as any);
}

describe('ConvexAdapter', () => {
  let adapter: ConvexAdapter;
  let client: PublicClient;

  beforeEach(() => {
    adapter = new ConvexAdapter();
    client = { readContract: vi.fn() } as any;
  });

  describe('protocol configuration', () => {
    it('has correct metadata', () => {
      expect(adapter.protocol.id).toBe('convex');
      expect(adapter.protocol.name).toBe('Convex Finance');
      expect(adapter.protocol.category).toBe('yield-aggregator');
      expect(adapter.protocol.website).toBe('https://www.convexfinance.com');
    });

    it('supports Ethereum only', () => {
      expect(adapter.supportedChains).toEqual([1]);
    });
  });

  describe('hasPositions', () => {
    it('is true with staked CVX', async () => {
      setup(client, { stakedCvx: 1n });
      expect(await adapter.hasPositions(client, USER, 1)).toBe(true);
    });

    it('is true with locked CVX', async () => {
      setup(client, { lockedCvx: 1n });
      expect(await adapter.hasPositions(client, USER, 1)).toBe(true);
    });

    it('does not scan pools once CVX is found', async () => {
      setup(client, { stakedCvx: 1n, poolLength: 5 });
      await adapter.hasPositions(client, USER, 1);
      const fns = vi.mocked(client.readContract).mock.calls.map((c: any) => c[0].functionName);
      expect(fns).not.toContain('poolLength');
    });

    it('is true with an LP balance in a pool', async () => {
      setup(client, { poolLength: 5, poolBalances: { 3: 10n } });
      expect(await adapter.hasPositions(client, USER, 1)).toBe(true);
    });

    it('is false when nothing is held', async () => {
      setup(client, { poolLength: 5 });
      expect(await adapter.hasPositions(client, USER, 1)).toBe(false);
    });

    it('only scans the first 10 pools', async () => {
      setup(client, { poolLength: 100, poolBalances: { 15: 10n } });
      expect(await adapter.hasPositions(client, USER, 1)).toBe(false);

      const infoCalls = vi
        .mocked(client.readContract)
        .mock.calls.filter((c: any) => c[0].functionName === 'poolInfo');
      expect(infoCalls).toHaveLength(10);
    });

    it('skips a failing pool and keeps scanning', async () => {
      setup(client, { poolLength: 5, failingPools: [0], poolBalances: { 1: 5n } });
      expect(await adapter.hasPositions(client, USER, 1)).toBe(true);
    });

    it('is false for unsupported chains', async () => {
      setup(client);
      expect(await adapter.hasPositions(client, USER, 42161 as any)).toBe(false);
      expect(client.readContract).not.toHaveBeenCalled();
    });

    it('is false when the outer reads throw', async () => {
      vi.mocked(client.readContract).mockRejectedValue(new Error('RPC'));
      expect(await adapter.hasPositions(client, USER, 1)).toBe(false);
    });
  });

  describe('getPositions', () => {
    it('returns [] for unsupported chains', async () => {
      expect(await adapter.getPositions(client, USER, 42161 as any)).toEqual([]);
    });

    it('returns [] when nothing is held', async () => {
      setup(client, { poolLength: 3 });
      expect(await adapter.getPositions(client, USER, 1)).toEqual([]);
    });

    it('builds a staked CVX position with pending CRV', async () => {
      setup(client, { stakedCvx: 5n * 10n ** 18n, earnedCvx: 10n ** 18n });
      const [p] = await adapter.getPositions(client, USER, 1);

      expect(p.id).toBe('convex-staked-cvx-1');
      expect(p.type).toBe('stake');
      expect(p.tokens[0].symbol).toBe('CVX');
      expect(p.tokens[0].address).toBe(cfg.cvx);
      expect(p.tokens[0].balanceFormatted).toBe('5');
      expect(p.metadata?.pendingRewards).toBe('1 CRV');
    });

    it('builds a locked vlCVX position', async () => {
      setup(client, { lockedCvx: 2n * 10n ** 18n });
      const [p] = await adapter.getPositions(client, USER, 1);

      expect(p.id).toBe('convex-locked-cvx-1');
      expect(p.type).toBe('locked');
      expect(p.tokens[0].symbol).toBe('vlCVX');
      expect(p.metadata?.lockType).toBe('vote-locked');
    });

    it('builds an LP farm position', async () => {
      setup(client, {
        poolLength: 3,
        poolBalances: { 2: 7n * 10n ** 18n },
        poolEarned: 5n * 10n ** 17n,
        symbols: { 2: 'crv3pool' },
      });
      const [p] = await adapter.getPositions(client, USER, 1);

      expect(p.id).toBe('convex-lp-2-1');
      expect(p.type).toBe('farm');
      expect(p.tokens[0].symbol).toBe('crv3pool');
      expect(p.tokens[0].address).toBe(LP(2));
      expect(p.tokens[0].balanceFormatted).toBe('7');
      expect(p.metadata).toMatchObject({ poolId: 2, pendingRewards: '0.5 CRV' });
    });

    it('uses the fallback symbol "UNKNOWN" from the base adapter when symbol() fails', async () => {
      setup(client, { poolLength: 1, poolBalances: { 0: 1n }, symbols: { 0: null } });
      const [p] = await adapter.getPositions(client, USER, 1);
      // getTokenSymbol swallows the error and returns 'UNKNOWN' (truthy), so
      // the `cvx-LP-<i>` fallback is not reached.
      expect(p.tokens[0].symbol).toBe('UNKNOWN');
    });

    it('skips shutdown pools', async () => {
      setup(client, {
        poolLength: 3,
        shutdown: [1],
        poolBalances: { 0: 1n, 1: 1n, 2: 1n },
      });
      const result = await adapter.getPositions(client, USER, 1);
      expect(result.map((p) => p.id)).toEqual(['convex-lp-0-1', 'convex-lp-2-1']);
    });

    it('skips pools whose poolInfo fails', async () => {
      setup(client, {
        poolLength: 3,
        failingPools: [0],
        poolBalances: { 0: 1n, 1: 1n },
      });
      const result = await adapter.getPositions(client, USER, 1);
      expect(result.map((p) => p.id)).toEqual(['convex-lp-1-1']);
    });

    it('only scans the first 20 pools', async () => {
      setup(client, { poolLength: 100, poolBalances: { 25: 1n } });
      expect(await adapter.getPositions(client, USER, 1)).toEqual([]);

      const infoCalls = vi
        .mocked(client.readContract)
        .mock.calls.filter((c: any) => c[0].functionName === 'poolInfo');
      expect(infoCalls).toHaveLength(20);
    });

    it('returns all position kinds together, in order', async () => {
      setup(client, {
        stakedCvx: 1n,
        lockedCvx: 1n,
        poolLength: 2,
        poolBalances: { 1: 1n },
      });
      const result = await adapter.getPositions(client, USER, 1);
      expect(result.map((p) => p.type)).toEqual(['stake', 'locked', 'farm']);
    });

    it('returns [] and logs when the top-level reads throw', async () => {
      const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
      vi.mocked(client.readContract).mockRejectedValue(new Error('RPC'));

      expect(await adapter.getPositions(client, USER, 1)).toEqual([]);
      expect(spy).toHaveBeenCalled();
      spy.mockRestore();
    });
  });

  describe('getYieldRates', () => {
    it('returns [] (APY needs off-chain data)', async () => {
      expect(await adapter.getYieldRates(client, 1)).toEqual([]);
    });
  });

  describe('getAddresses', () => {
    it('returns config for Ethereum', () => {
      expect((adapter as any).getAddresses(1)).toEqual(cfg);
    });

    it('returns null for unsupported chains', () => {
      expect((adapter as any).getAddresses(42161)).toBeNull();
    });
  });
});
