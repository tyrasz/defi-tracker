import { describe, it, expect, vi } from 'vitest';
import type { Position } from '@/types/portfolio';
import { chainRegistry } from '@/chains';
import { portfolioAggregator } from './portfolio-aggregator';

vi.mock('@/chains', () => ({
  chainRegistry: {
    getClient: vi.fn(() => ({})),
    getSupportedChainIds: vi.fn(() => [1]),
    getChain: vi.fn(),
  },
}));

vi.mock('@/protocols', () => ({
  protocolRegistry: { getAdaptersForChain: vi.fn(() => []) },
}));

const groupByChain = (positions: Position[], chains: number[]) =>
  (portfolioAggregator as any).groupByChain(positions, chains);

describe('PortfolioAggregator.groupByChain branch coverage', () => {
  it('uses the configured chain name when the chain is registered', () => {
    vi.mocked(chainRegistry.getChain).mockReturnValue({ name: 'Ethereum' } as any);
    expect(groupByChain([], [1])[1].chainName).toBe('Ethereum');
  });

  it('falls back to "Chain <id>" when the chain is not registered', () => {
    vi.mocked(chainRegistry.getChain).mockReturnValue(undefined as any);
    const result = groupByChain([], [999]);

    expect(result[999]).toEqual({
      chainId: 999,
      chainName: 'Chain 999',
      totalValueUsd: 0,
      positions: [],
    });
  });
});
