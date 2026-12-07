import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { PublicClient } from 'viem';
import { MakerAdapter } from './adapter';
import { MAKER_ADDRESSES } from './addresses';

const USER = '0x742d35Cc6634C0532925a3b844Bc9e7595f0bEb' as const;
const cfg = MAKER_ADDRESSES[1]!;

const RAY = 10n ** 27n;
const SECONDS_PER_YEAR = 365.25 * 24 * 60 * 60;
// ~5% APY expressed as a per-second ray rate
const DSR_5_PCT = BigInt(Math.round(Math.pow(1.05, 1 / SECONDS_PER_YEAR) * 1e27));

interface Scenario {
  sDAI?: bigint;
  sUSDS?: bigint;
  dsr?: bigint | Error;
  daiAssets?: bigint;
  usdsAssets?: bigint;
}

function setup(client: PublicClient, s: Scenario = {}) {
  vi.mocked(client.readContract).mockImplementation((async (req: any) => {
    const { address, functionName } = req;
    if (functionName === 'balanceOf') {
      if (address === cfg.sDAI) return s.sDAI ?? 0n;
      if (address === cfg.sUSDS) return s.sUSDS ?? 0n;
    }
    if (functionName === 'convertToAssets') {
      if (address === cfg.sDAI) return s.daiAssets ?? req.args[0];
      if (address === cfg.sUSDS) return s.usdsAssets ?? req.args[0];
    }
    if (functionName === 'dsr' && address === cfg.pot) {
      if (s.dsr instanceof Error) throw s.dsr;
      return s.dsr ?? RAY;
    }
    throw new Error(`unmocked ${functionName} @ ${address}`);
  }) as any);
}

describe('MakerAdapter', () => {
  let adapter: MakerAdapter;
  let client: PublicClient;

  beforeEach(() => {
    adapter = new MakerAdapter();
    client = { readContract: vi.fn() } as any;
  });

  describe('protocol configuration', () => {
    it('has correct metadata', () => {
      expect(adapter.protocol.id).toBe('maker');
      expect(adapter.protocol.name).toBe('Sky (Maker)');
      expect(adapter.protocol.category).toBe('cdp');
      expect(adapter.protocol.website).toBe('https://sky.money');
    });

    it('supports Ethereum only', () => {
      expect(adapter.supportedChains).toEqual([1]);
    });
  });

  describe('hasPositions', () => {
    it('is true with sDAI', async () => {
      setup(client, { sDAI: 1n });
      expect(await adapter.hasPositions(client, USER, 1)).toBe(true);
    });

    it('is true with sUSDS', async () => {
      setup(client, { sUSDS: 1n });
      expect(await adapter.hasPositions(client, USER, 1)).toBe(true);
    });

    it('is false with neither', async () => {
      setup(client);
      expect(await adapter.hasPositions(client, USER, 1)).toBe(false);
    });

    it('is false for unsupported chains', async () => {
      expect(await adapter.hasPositions(client, USER, 42161 as any)).toBe(false);
      expect(client.readContract).not.toHaveBeenCalled();
    });

    it('is false when the RPC throws', async () => {
      vi.mocked(client.readContract).mockRejectedValue(new Error('RPC'));
      expect(await adapter.hasPositions(client, USER, 1)).toBe(false);
    });
  });

  describe('getPositions', () => {
    it('returns [] for unsupported chains', async () => {
      expect(await adapter.getPositions(client, USER, 42161 as any)).toEqual([]);
    });

    it('returns [] with no balances', async () => {
      setup(client);
      expect(await adapter.getPositions(client, USER, 1)).toEqual([]);
    });

    it('builds an sDAI savings position with DSR yield', async () => {
      setup(client, { sDAI: 10n ** 18n, daiAssets: 11n * 10n ** 17n, dsr: DSR_5_PCT });
      const [p] = await adapter.getPositions(client, USER, 1);

      expect(p.id).toBe('maker-sdai-1');
      expect(p.type).toBe('savings');
      expect(p.tokens[0]).toMatchObject({
        address: cfg.sDAI,
        symbol: 'sDAI',
        decimals: 18,
        balance: 10n ** 18n,
        balanceFormatted: '1',
      });
      expect(p.yield!.apy).toBeCloseTo(0.05, 4);
      expect(p.yield!.apr).toBe(p.yield!.apy);
      expect(p.metadata?.underlyingDAI).toBe('1.1');
    });

    it('builds an sUSDS savings position', async () => {
      setup(client, { sUSDS: 2n * 10n ** 18n, usdsAssets: 21n * 10n ** 17n, dsr: DSR_5_PCT });
      const [p] = await adapter.getPositions(client, USER, 1);

      expect(p.id).toBe('maker-susds-1');
      expect(p.tokens[0].symbol).toBe('sUSDS');
      expect(p.metadata?.underlyingUSDS).toBe('2.1');
      expect(p.yield!.apy).toBeCloseTo(0.05, 4);
    });

    it('returns both positions, sDAI first', async () => {
      setup(client, { sDAI: 1n, sUSDS: 1n });
      const result = await adapter.getPositions(client, USER, 1);
      expect(result.map((p) => p.id)).toEqual(['maker-sdai-1', 'maker-susds-1']);
    });

    it('reports 0 yield when the DSR read fails (position still returned)', async () => {
      setup(client, { sDAI: 1n, dsr: new Error('no pot') });
      const [p] = await adapter.getPositions(client, USER, 1);
      expect(p.yield).toEqual({ apy: 0, apr: 0 });
    });

    it('returns [] and logs when a balance read throws', async () => {
      const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
      vi.mocked(client.readContract).mockRejectedValue(new Error('RPC'));

      expect(await adapter.getPositions(client, USER, 1)).toEqual([]);
      expect(spy).toHaveBeenCalled();
      spy.mockRestore();
    });

    it('keeps the sDAI position when the sUSDS read throws', async () => {
      const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
      vi.mocked(client.readContract).mockImplementation((async (req: any) => {
        if (req.address === cfg.sUSDS) throw new Error('RPC');
        if (req.functionName === 'balanceOf') return 1n;
        if (req.functionName === 'convertToAssets') return 1n;
        if (req.functionName === 'dsr') return RAY;
        throw new Error('unmocked');
      }) as any);

      const result = await adapter.getPositions(client, USER, 1);
      expect(result.map((p) => p.id)).toEqual(['maker-sdai-1']);
      spy.mockRestore();
    });
  });

  describe('getYieldRates', () => {
    it('returns sDAI and sUSDS rates from the DSR', async () => {
      setup(client, { dsr: DSR_5_PCT });
      const rates = await adapter.getYieldRates(client, 1);

      expect(rates).toHaveLength(2);
      expect(rates[0]).toMatchObject({
        protocol: 'maker',
        chainId: 1,
        asset: cfg.sDAI,
        assetSymbol: 'sDAI',
        type: 'savings',
      });
      expect(rates[1]).toMatchObject({ asset: cfg.sUSDS, assetSymbol: 'sUSDS' });
      expect(rates[0].apy).toBeCloseTo(0.05, 4);
      expect(rates[1].apy).toBe(rates[0].apy);
    });

    it('computes 0% APY for a DSR of exactly 1 ray', async () => {
      setup(client, { dsr: RAY });
      const rates = await adapter.getYieldRates(client, 1);
      expect(rates[0].apy).toBeCloseTo(0, 10);
    });

    it('still returns rates (at 0%) when the DSR read fails', async () => {
      setup(client, { dsr: new Error('revert') });
      const rates = await adapter.getYieldRates(client, 1);
      expect(rates).toHaveLength(2);
      expect(rates.every((r) => r.apy === 0)).toBe(true);
    });

    it('returns [] for unsupported chains', async () => {
      expect(await adapter.getYieldRates(client, 42161 as any)).toEqual([]);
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
