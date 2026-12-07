import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { PublicClient } from 'viem';
import { UniswapV3Adapter } from './adapter';
import { UNISWAP_V3_ADDRESSES } from './addresses';

const USER = '0x742d35Cc6634C0532925a3b844Bc9e7595f0bEb' as const;
const ZERO = '0x0000000000000000000000000000000000000000' as const;
const USDC = '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48' as const;
const WETH = '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2' as const;
const POOL = '0x8ad599c3A0ff1De082011EFDDc58f1908eb6e6D8' as const;
const eth = UNISWAP_V3_ADDRESSES[1]!;

interface Pos {
  token0?: `0x${string}`;
  token1?: `0x${string}`;
  fee?: number;
  tickLower?: number;
  tickUpper?: number;
  liquidity?: bigint;
  owed0?: bigint;
  owed1?: bigint;
}

/** Shape of NonfungiblePositionManager.positions() */
const positionTuple = (p: Pos = {}) =>
  [
    0n,
    ZERO,
    p.token0 ?? USDC,
    p.token1 ?? WETH,
    p.fee ?? 3000,
    p.tickLower ?? -100,
    p.tickUpper ?? 100,
    p.liquidity ?? 1000n,
    0n,
    0n,
    p.owed0 ?? 0n,
    p.owed1 ?? 0n,
  ] as const;

interface Scenario {
  nftBalance?: bigint;
  tokenIds?: (bigint | Error)[];
  positions?: Record<string, Pos | Error>; // keyed by tokenId.toString()
  pool?: `0x${string}` | Error;
  tick?: number;
  decimals?: Record<string, number>;
  symbols?: Record<string, string>;
}

function setup(client: PublicClient, s: Scenario = {}) {
  const ids = s.tokenIds ?? [];

  vi.mocked(client.readContract).mockImplementation((async (req: any) => {
    const { functionName, address, args } = req;
    if (functionName === 'balanceOf' && address === eth.nftPositionManager) {
      return s.nftBalance ?? BigInt(ids.length);
    }
    if (functionName === 'getPool') {
      if (s.pool instanceof Error) throw s.pool;
      return s.pool ?? POOL;
    }
    if (functionName === 'slot0') return [0n, s.tick ?? 0, 0, 0, 0, 0, true];
    if (functionName === 'decimals') return s.decimals?.[address] ?? (address === USDC ? 6 : 18);
    if (functionName === 'symbol') return s.symbols?.[address] ?? (address === USDC ? 'USDC' : 'WETH');
    throw new Error(`unmocked ${functionName}`);
  }) as any);

  vi.mocked(client.multicall).mockImplementation((async ({ contracts }: any) => {
    return contracts.map((c: any) => {
      if (c.functionName === 'tokenOfOwnerByIndex') {
        const v = ids[Number(c.args[1])];
        return v instanceof Error
          ? { status: 'failure', error: v }
          : { status: 'success', result: v };
      }
      if (c.functionName === 'positions') {
        const v = s.positions?.[c.args[0].toString()] ?? {};
        return v instanceof Error
          ? { status: 'failure', error: v }
          : { status: 'success', result: positionTuple(v) };
      }
      return { status: 'failure', error: new Error('unmocked') };
    });
  }) as any);
}

describe('UniswapV3Adapter', () => {
  let adapter: UniswapV3Adapter;
  let client: PublicClient;

  beforeEach(() => {
    adapter = new UniswapV3Adapter();
    client = { readContract: vi.fn(), multicall: vi.fn() } as any;
  });

  describe('protocol configuration', () => {
    it('has correct metadata', () => {
      expect(adapter.protocol.id).toBe('uniswap-v3');
      expect(adapter.protocol.name).toBe('Uniswap V3');
      expect(adapter.protocol.category).toBe('dex');
      expect(adapter.protocol.website).toBe('https://uniswap.org');
    });

    it('supports Ethereum, Arbitrum, Optimism and Base', () => {
      expect(adapter.supportedChains).toEqual([1, 42161, 10, 8453]);
    });
  });

  describe('hasPositions', () => {
    it('is true when the user owns position NFTs', async () => {
      setup(client, { nftBalance: 2n });
      expect(await adapter.hasPositions(client, USER, 1)).toBe(true);
    });

    it('is false with zero NFTs', async () => {
      setup(client, { nftBalance: 0n });
      expect(await adapter.hasPositions(client, USER, 1)).toBe(false);
    });

    it('is false for unsupported chains', async () => {
      expect(await adapter.hasPositions(client, USER, 137 as any)).toBe(false);
      expect(client.readContract).not.toHaveBeenCalled();
    });

    it('is false when the RPC throws', async () => {
      vi.mocked(client.readContract).mockRejectedValue(new Error('RPC'));
      expect(await adapter.hasPositions(client, USER, 1)).toBe(false);
    });

    it('uses the Base-specific position manager on Base', async () => {
      vi.mocked(client.readContract).mockResolvedValue(1n);
      await adapter.hasPositions(client, USER, 8453);
      expect(vi.mocked(client.readContract).mock.calls[0][0]).toMatchObject({
        address: UNISWAP_V3_ADDRESSES[8453]!.nftPositionManager,
      });
    });
  });

  describe('getPositions', () => {
    it('returns [] for unsupported chains', async () => {
      expect(await adapter.getPositions(client, USER, 137 as any)).toEqual([]);
    });

    it('returns [] and skips multicall with zero NFTs', async () => {
      setup(client, { nftBalance: 0n });
      expect(await adapter.getPositions(client, USER, 1)).toEqual([]);
      expect(client.multicall).not.toHaveBeenCalled();
    });

    it('builds a liquidity position with uncollected fees and metadata', async () => {
      setup(client, {
        tokenIds: [42n],
        positions: {
          '42': {
            fee: 500,
            tickLower: -200,
            tickUpper: 200,
            liquidity: 123n,
            owed0: 1_500_000n, // 1.5 USDC
            owed1: 2n * 10n ** 18n, // 2 WETH
          },
        },
        tick: 0,
      });

      const [p] = await adapter.getPositions(client, USER, 1);

      expect(p.id).toBe('uniswap-v3-1-42');
      expect(p.type).toBe('liquidity');
      expect(p.tokens).toHaveLength(2);
      expect(p.tokens[0]).toMatchObject({
        address: USDC,
        symbol: 'USDC',
        decimals: 6,
        balance: 1_500_000n,
        balanceFormatted: '1.5',
      });
      expect(p.tokens[1]).toMatchObject({
        address: WETH,
        symbol: 'WETH',
        decimals: 18,
        balanceFormatted: '2',
      });
      expect(p.metadata).toEqual({
        tokenId: '42',
        fee: 0.05,
        tickLower: -200,
        tickUpper: 200,
        currentTick: 0,
        inRange: true,
        liquidity: '123',
      });
    });

    it.each([
      [500, 0.05],
      [3000, 0.3],
      [10000, 1],
    ])('converts fee tier %i to %s%%', async (fee, pct) => {
      setup(client, { tokenIds: [1n], positions: { '1': { fee } } });
      const [p] = await adapter.getPositions(client, USER, 1);
      expect(p.metadata?.fee).toBe(pct);
    });

    describe('range detection', () => {
      const run = async (tick: number) => {
        setup(client, {
          tokenIds: [1n],
          positions: { '1': { tickLower: -100, tickUpper: 100 } },
          tick,
        });
        const [p] = await adapter.getPositions(client, USER, 1);
        return p.metadata;
      };

      it('in range when tick is inside', async () => {
        expect(await run(0)).toMatchObject({ inRange: true, currentTick: 0 });
      });

      it('in range on the lower boundary', async () => {
        expect((await run(-100))!.inRange).toBe(true);
      });

      it('in range on the upper boundary', async () => {
        expect((await run(100))!.inRange).toBe(true);
      });

      it('out of range below', async () => {
        expect((await run(-101))!.inRange).toBe(false);
      });

      it('out of range above', async () => {
        expect((await run(101))!.inRange).toBe(false);
      });
    });

    it('defaults to inRange=true / tick 0 when the pool does not exist', async () => {
      setup(client, { tokenIds: [1n], pool: ZERO });
      const [p] = await adapter.getPositions(client, USER, 1);
      expect(p.metadata).toMatchObject({ inRange: true, currentTick: 0 });
    });

    it('defaults to inRange=true when the pool lookup throws', async () => {
      setup(client, { tokenIds: [1n], pool: new Error('RPC') });
      const [p] = await adapter.getPositions(client, USER, 1);
      expect(p).toBeDefined();
      expect(p.metadata?.inRange).toBe(true);
    });

    it('skips positions with no liquidity and nothing owed', async () => {
      setup(client, {
        tokenIds: [1n, 2n],
        positions: { '1': { liquidity: 0n }, '2': { liquidity: 5n } },
      });
      const result = await adapter.getPositions(client, USER, 1);
      expect(result.map((p) => p.id)).toEqual(['uniswap-v3-1-2']);
    });

    it('keeps closed positions that still have fees owed', async () => {
      setup(client, {
        tokenIds: [1n],
        positions: { '1': { liquidity: 0n, owed0: 1n } },
      });
      expect(await adapter.getPositions(client, USER, 1)).toHaveLength(1);
    });

    it('handles multiple NFTs', async () => {
      setup(client, { tokenIds: [10n, 20n, 30n] });
      const result = await adapter.getPositions(client, USER, 1);
      expect(result.map((p) => p.metadata?.tokenId)).toEqual(['10', '20', '30']);
    });

    it('ignores token IDs whose lookup failed', async () => {
      setup(client, {
        nftBalance: 2n,
        tokenIds: [new Error('fail'), 7n],
      });
      const result = await adapter.getPositions(client, USER, 1);
      expect(result).toHaveLength(1);
      expect(result[0].metadata?.tokenId).toBe('7');
    });

    it('ignores positions whose multicall result failed', async () => {
      setup(client, {
        tokenIds: [1n, 2n],
        positions: { '1': new Error('fail') },
      });
      const result = await adapter.getPositions(client, USER, 1);
      expect(result.map((p) => p.metadata?.tokenId)).toEqual(['2']);
    });

    it('requests one tokenOfOwnerByIndex call per NFT', async () => {
      setup(client, { tokenIds: [1n, 2n, 3n] });
      await adapter.getPositions(client, USER, 1);

      const first = vi.mocked(client.multicall).mock.calls[0][0] as any;
      expect(first.contracts).toHaveLength(3);
      expect(first.contracts.map((c: any) => c.args[1])).toEqual([0n, 1n, 2n]);
    });

    it('returns [] and logs when the balance read throws', async () => {
      const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
      vi.mocked(client.readContract).mockRejectedValue(new Error('RPC'));

      expect(await adapter.getPositions(client, USER, 1)).toEqual([]);
      expect(spy).toHaveBeenCalled();
      spy.mockRestore();
    });

    it('works on Base using Base addresses', async () => {
      const base = UNISWAP_V3_ADDRESSES[8453]!;
      vi.mocked(client.readContract).mockImplementation((async (req: any) => {
        if (req.functionName === 'balanceOf') return 1n;
        if (req.functionName === 'getPool') return POOL;
        if (req.functionName === 'slot0') return [0n, 0, 0, 0, 0, 0, true];
        if (req.functionName === 'decimals') return 18;
        if (req.functionName === 'symbol') return 'TKN';
        throw new Error('unmocked');
      }) as any);
      vi.mocked(client.multicall)
        .mockResolvedValueOnce([{ status: 'success', result: 9n }] as any)
        .mockResolvedValueOnce([{ status: 'success', result: positionTuple() }] as any);

      const [p] = await adapter.getPositions(client, USER, 8453);
      expect(p.chainId).toBe(8453);
      expect(p.id).toBe('uniswap-v3-8453-9');

      const factoryCall = vi
        .mocked(client.readContract)
        .mock.calls.find((c: any) => c[0].functionName === 'getPool');
      expect((factoryCall![0] as any).address).toBe(base.factory);
    });
  });

  describe('getYieldRates', () => {
    it('returns [] (fee yield is not fixed)', async () => {
      expect(await adapter.getYieldRates(client, 1)).toEqual([]);
    });
  });

  describe('getAddresses', () => {
    it.each([1, 42161, 10, 8453] as const)('returns config for chain %i', (id) => {
      expect((adapter as any).getAddresses(id)).toEqual(UNISWAP_V3_ADDRESSES[id]);
    });

    it('returns null for unsupported chains', () => {
      expect((adapter as any).getAddresses(137)).toBeNull();
    });
  });
});
