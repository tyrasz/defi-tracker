import { describe, it, expect, beforeEach, vi } from 'vitest';
import type { Position } from '@/types/portfolio';
import type { YieldRate } from '@/protocols/types';
import { protocolRegistry } from '@/protocols';
import { yieldAnalyzer } from './yield-analyzer';

vi.mock('@/chains', () => ({
  chainRegistry: {
    getClient: vi.fn(() => ({})),
    getSupportedChainIds: vi.fn(() => [1]),
  },
}));

vi.mock('@/protocols', () => ({
  protocolRegistry: {
    getAdapter: vi.fn((id: string) => ({
      protocol: { name: id.toUpperCase(), id },
    })),
    getAdaptersForChain: vi.fn(() => []),
  },
}));

const TOKEN = '0x742d35Cc6634C0532925a3b844Bc9e7595f0bEb' as const;

const position = (over: Partial<Position> = {}): Position => ({
  id: 'p',
  protocol: { id: 'aave-v3', name: 'Aave V3', category: 'lending', website: '' },
  chainId: 1,
  type: 'supply',
  tokens: [
    {
      address: TOKEN,
      symbol: 'USDC',
      decimals: 6,
      balance: 1n,
      balanceFormatted: '1',
      priceUsd: 1,
      valueUsd: 10_000,
    },
  ],
  valueUsd: 10_000,
  yield: { apy: 0.03, apr: 0.03 },
  ...over,
});

const rate = (over: Partial<YieldRate> = {}): YieldRate => ({
  protocol: 'compound-v3',
  chainId: 1,
  asset: TOKEN,
  assetSymbol: 'USDC',
  type: 'supply',
  apy: 0.06,
  apr: 0.06,
  ...over,
});

const findOpportunities = (p: Position[], r: YieldRate[]) =>
  (yieldAnalyzer as any).findOpportunities(p, r);
const findIdleAssets = (p: Position[], r: YieldRate[]) =>
  (yieldAnalyzer as any).findIdleAssets(p, r);

describe('YieldAnalyzer branch coverage', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('findOpportunities', () => {
    it('ignores yield rates for non-equivalent assets', () => {
      const result = findOpportunities(
        [position()],
        [rate({ assetSymbol: 'WBTC', apy: 0.5, apr: 0.5 })]
      );
      expect(result).toEqual([]);
    });

    it('treats a missing apy as 0% when computing the improvement', () => {
      const p = position({ yield: {} as any });
      const result = findOpportunities([p], [rate({ apy: 0.05, apr: 0.05 })]);

      expect(result).toHaveLength(1);
      expect(result[0].betterAlternatives[0].apyImprovement).toBeCloseTo(0.05, 10);
    });

    it('skips positions that have no tokens', () => {
      const result = findOpportunities([position({ tokens: [] })], [rate()]);
      expect(result).toEqual([]);
    });

    it('falls back to the protocol id when the adapter is not registered', () => {
      vi.mocked(protocolRegistry.getAdapter).mockReturnValueOnce(undefined as any);
      const result = findOpportunities([position()], [rate({ protocol: 'mystery' })]);

      expect(result[0].betterAlternatives[0].protocolName).toBe('mystery');
    });

    it('uses the adapter name when it is registered', () => {
      const result = findOpportunities([position()], [rate()]);
      expect(result[0].betterAlternatives[0].protocolName).toBe('COMPOUND-V3');
    });

    it('does not skip the same protocol on a different chain', () => {
      const result = findOpportunities(
        [position()],
        [rate({ protocol: 'aave-v3', chainId: 42161, apy: 0.08, apr: 0.08 })]
      );
      expect(result[0].betterAlternatives).toHaveLength(1);
      expect(result[0].betterAlternatives[0].chainId).toBe(42161);
    });

    it('skips the same protocol on the same chain even with a higher APY', () => {
      const result = findOpportunities(
        [position()],
        [rate({ protocol: 'aave-v3', chainId: 1, apy: 0.2, apr: 0.2 })]
      );
      expect(result).toEqual([]);
    });
  });

  describe('findIdleAssets', () => {
    const idle = (over: Partial<Position> = {}) =>
      position({ yield: undefined, protocol: { id: 'wallet', name: 'Wallet', category: 'wallet', website: '' } as any, ...over });

    it('skips idle positions that have no tokens', () => {
      expect(findIdleAssets([idle({ tokens: [] })], [rate()])).toEqual([]);
    });

    it('falls back to the protocol id when the adapter is not registered', () => {
      vi.mocked(protocolRegistry.getAdapter).mockReturnValueOnce(undefined as any);
      const [asset] = findIdleAssets([idle()], [rate({ protocol: 'mystery' })]);

      expect(asset.bestYieldOpportunities[0].protocolName).toBe('mystery');
    });

    it('uses the adapter name when it is registered', () => {
      const [asset] = findIdleAssets([idle()], [rate()]);
      expect(asset.bestYieldOpportunities[0].protocolName).toBe('COMPOUND-V3');
      expect(asset.bestYieldOpportunities[0].annualGainUsd).toBeCloseTo(600, 6);
    });

    it('ignores rates for non-equivalent assets', () => {
      expect(findIdleAssets([idle()], [rate({ assetSymbol: 'WBTC' })])).toEqual([]);
    });
  });
});
