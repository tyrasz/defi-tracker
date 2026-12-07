import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { PublicClient } from 'viem';
import { AaveV3Adapter } from './aave-v3/adapter';
import { SparkAdapter } from './spark/adapter';

/**
 * Spark is a fork of Aave V3 and its adapter is identical apart from names
 * and addresses, so the same branch-level scenarios run against both.
 */
const USER = '0x742d35Cc6634C0532925a3b844Bc9e7595f0bEb' as const;
const USDC = '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48' as const;
const WETH = '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2' as const;
const RAY = 10n ** 27n;

interface Reserve {
  symbol: string;
  token: `0x${string}`;
  aToken?: bigint;
  stableDebt?: bigint;
  variableDebt?: bigint;
  liquidityRate?: bigint;
  collateral?: boolean;
  failed?: boolean;
  decimals?: number;
}

/** Shape of getUserReserveData() */
const userTuple = (r: Reserve) =>
  [
    r.aToken ?? 0n,
    r.stableDebt ?? 0n,
    r.variableDebt ?? 0n,
    0n,
    0n,
    0n,
    r.liquidityRate ?? 0n,
    0,
    r.collateral ?? false,
  ] as const;

function setup(
  client: PublicClient,
  reserves: Reserve[],
  opts: { healthFactor?: bigint | Error } = {}
) {
  vi.mocked(client.readContract).mockImplementation((async (req: any) => {
    switch (req.functionName) {
      case 'getAllReservesTokens':
        return reserves.map((r) => ({ symbol: r.symbol, tokenAddress: r.token }));
      case 'getUserAccountData': {
        if (opts.healthFactor instanceof Error) throw opts.healthFactor;
        return [0n, 0n, 0n, 0n, 0n, opts.healthFactor ?? 0n];
      }
      case 'decimals':
        return reserves.find((r) => r.token === req.address)?.decimals ?? 18;
      default:
        throw new Error(`unmocked ${req.functionName}`);
    }
  }) as any);

  vi.mocked(client.multicall).mockImplementation((async ({ contracts }: any) =>
    contracts.map((c: any) => {
      const r = reserves.find((x) => x.token === c.args[0])!;
      if (r.failed) return { status: 'failure', error: new Error('fail') };
      if (c.functionName === 'getUserReserveData') {
        return { status: 'success', result: userTuple(r) };
      }
      // getReserveData: liquidityRate lives at index 5
      return {
        status: 'success',
        result: [0n, 0n, 0n, 0n, 0n, r.liquidityRate ?? 0n],
      };
    })) as any);
}

describe.each([
  ['AaveV3Adapter', () => new AaveV3Adapter(), 'aave-v3'],
  ['SparkAdapter', () => new SparkAdapter(), 'spark'],
])('%s branch coverage', (_name, make, id) => {
  let adapter: AaveV3Adapter | SparkAdapter;
  let client: PublicClient;

  beforeEach(() => {
    adapter = make();
    client = { readContract: vi.fn(), multicall: vi.fn() } as any;
  });

  describe('supply positions', () => {
    it("is typed 'collateral' when usage-as-collateral is enabled", async () => {
      setup(client, [{ symbol: 'USDC', token: USDC, aToken: 1n, collateral: true, decimals: 6 }]);
      const [p] = await adapter.getPositions(client, USER, 1);
      expect(p.type).toBe('collateral');
    });

    it("is typed 'supply' when usage-as-collateral is disabled", async () => {
      setup(client, [{ symbol: 'USDC', token: USDC, aToken: 1n, collateral: false, decimals: 6 }]);
      const [p] = await adapter.getPositions(client, USER, 1);
      expect(p.type).toBe('supply');
      expect(p.id).toBe(`${id}-supply-1-${USDC}`);
    });

    it('converts the liquidity ray into an APY fraction', async () => {
      setup(client, [
        { symbol: 'USDC', token: USDC, aToken: 1n, liquidityRate: RAY / 20n, decimals: 6 },
      ]);
      const [p] = await adapter.getPositions(client, USER, 1);
      expect(p.yield!.apy).toBeCloseTo(0.05, 10);
      expect(p.yield!.apr).toBe(p.yield!.apy);
    });
  });

  describe('health factor', () => {
    const reserves: Reserve[] = [
      { symbol: 'USDC', token: USDC, aToken: 1n, variableDebt: 1n, stableDebt: 1n, decimals: 6 },
    ];

    it('is attached to supply, variable and stable positions when > 0', async () => {
      setup(client, reserves, { healthFactor: 3n * 10n ** 18n / 2n });
      const result = await adapter.getPositions(client, USER, 1);

      expect(result).toHaveLength(3);
      for (const p of result) expect(p.healthFactor).toBeCloseTo(1.5, 10);
    });

    it('is undefined on every position when the account health factor is 0', async () => {
      setup(client, reserves, { healthFactor: 0n });
      const result = await adapter.getPositions(client, USER, 1);

      expect(result).toHaveLength(3);
      for (const p of result) expect(p.healthFactor).toBeUndefined();
    });

    it('is undefined, but positions are still returned, when the read throws', async () => {
      setup(client, reserves, { healthFactor: new Error('RPC') });
      const result = await adapter.getPositions(client, USER, 1);

      expect(result).toHaveLength(3);
      for (const p of result) expect(p.healthFactor).toBeUndefined();
    });
  });

  describe('debt positions', () => {
    it('builds a variable-rate borrow position', async () => {
      setup(client, [{ symbol: 'WETH', token: WETH, variableDebt: 2n * 10n ** 18n }], {
        healthFactor: 2n * 10n ** 18n,
      });
      const [p] = await adapter.getPositions(client, USER, 1);

      expect(p.id).toBe(`${id}-borrow-variable-1-${WETH}`);
      expect(p.type).toBe('borrow');
      expect(p.tokens[0]).toMatchObject({ symbol: 'WETH', balanceFormatted: '2' });
      expect(p.yield).toBeUndefined();
      expect(p.healthFactor).toBe(2);
    });

    it('builds a stable-rate borrow position', async () => {
      setup(client, [{ symbol: 'USDC', token: USDC, stableDebt: 5_000_000n, decimals: 6 }]);
      const [p] = await adapter.getPositions(client, USER, 1);

      expect(p.id).toBe(`${id}-borrow-stable-1-${USDC}`);
      expect(p.type).toBe('borrow');
      expect(p.tokens[0].balance).toBe(5_000_000n);
      expect(p.tokens[0].balanceFormatted).toBe('5');
    });

    it('emits supply, variable and stable positions for one reserve, in that order', async () => {
      setup(client, [
        { symbol: 'USDC', token: USDC, aToken: 1n, variableDebt: 1n, stableDebt: 1n, decimals: 6 },
      ]);
      const result = await adapter.getPositions(client, USER, 1);
      expect(result.map((p) => p.id)).toEqual([
        `${id}-supply-1-${USDC}`,
        `${id}-borrow-variable-1-${USDC}`,
        `${id}-borrow-stable-1-${USDC}`,
      ]);
    });

    it('emits nothing for a reserve with all-zero balances', async () => {
      setup(client, [{ symbol: 'USDC', token: USDC }]);
      expect(await adapter.getPositions(client, USER, 1)).toEqual([]);
    });
  });

  describe('multiple reserves', () => {
    it('skips failed multicall entries without shifting the others', async () => {
      setup(client, [
        { symbol: 'USDC', token: USDC, aToken: 1n, failed: true, decimals: 6 },
        { symbol: 'WETH', token: WETH, aToken: 1n },
      ]);
      const result = await adapter.getPositions(client, USER, 1);
      expect(result).toHaveLength(1);
      expect(result[0].tokens[0].symbol).toBe('WETH');
    });

    it('returns [] for an empty reserves list', async () => {
      setup(client, []);
      expect(await adapter.getPositions(client, USER, 1)).toEqual([]);
    });
  });

  describe('getYieldRates', () => {
    it('maps each reserve liquidity rate to a supply rate', async () => {
      setup(client, [
        { symbol: 'USDC', token: USDC, liquidityRate: RAY / 25n, decimals: 6 },
        { symbol: 'WETH', token: WETH, liquidityRate: RAY / 100n },
      ]);
      const rates = await adapter.getYieldRates(client, 1);

      expect(rates).toHaveLength(2);
      expect(rates[0]).toMatchObject({
        protocol: id,
        chainId: 1,
        asset: USDC,
        assetSymbol: 'USDC',
        type: 'supply',
      });
      expect(rates[0].apy).toBeCloseTo(0.04, 10);
      expect(rates[1].apy).toBeCloseTo(0.01, 10);
    });

    it('skips reserves whose multicall failed', async () => {
      setup(client, [
        { symbol: 'USDC', token: USDC, failed: true },
        { symbol: 'WETH', token: WETH, liquidityRate: RAY / 100n },
      ]);
      const rates = await adapter.getYieldRates(client, 1);
      expect(rates.map((r) => r.assetSymbol)).toEqual(['WETH']);
    });

    it('returns [] when the reserves list read throws', async () => {
      const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
      vi.mocked(client.readContract).mockRejectedValue(new Error('RPC'));
      expect(await adapter.getYieldRates(client, 1)).toEqual([]);
      spy.mockRestore();
    });
  });
});
