import { describe, it, expect, beforeEach, vi } from 'vitest';
import type { PublicClient } from 'viem';
import { priceFetcher } from './price-fetcher';
import * as chainlink from './chainlink';

vi.mock('./chainlink', () => ({
  getChainlinkPrice: vi.fn(),
  hasChainlinkFeed: vi.fn(),
}));

vi.mock('@/chains', () => ({
  chainRegistry: {
    getClient: vi.fn(),
    getSupportedChainIds: vi.fn(() => [1]),
    getChain: vi.fn(() => ({ name: 'Ethereum' })),
  },
}));

const client = {} as PublicClient;

describe('PriceFetcher ETH-derivative branch coverage', () => {
  beforeEach(() => {
    priceFetcher.clearCache();
    vi.clearAllMocks();
    vi.mocked(chainlink.hasChainlinkFeed).mockReturnValue(false);
  });

  it.each(['stETH', 'wstETH', 'rETH', 'cbETH'])(
    'returns price 0 for %s when the ETH feed is unavailable',
    async (symbol) => {
      vi.mocked(chainlink.getChainlinkPrice).mockResolvedValue(null);
      const addr = `0x${symbol.length}${symbol.charCodeAt(0)}`.padEnd(42, '0') as `0x${string}`;

      const result = await priceFetcher.getPrice(client, addr, symbol, 1);

      expect(result.priceUsd).toBe(0);
      expect(result.source).toBe('dex');
      expect(chainlink.getChainlinkPrice).toHaveBeenCalledWith(client, 'ETH', 1);
    }
  );

  it('does not cache a failed ETH-derivative lookup', async () => {
    const addr = `0x${'1'.repeat(40)}` as const;
    vi.mocked(chainlink.getChainlinkPrice).mockResolvedValueOnce(null).mockResolvedValueOnce(2000);

    const first = await priceFetcher.getPrice(client, addr, 'rETH', 1);
    const second = await priceFetcher.getPrice(client, addr, 'rETH', 1);

    expect(first.priceUsd).toBe(0);
    expect(second.priceUsd).toBe(2000);
    expect(chainlink.getChainlinkPrice).toHaveBeenCalledTimes(2);
  });

  it('applies the 1.15 premium to wstETH only', async () => {
    vi.mocked(chainlink.getChainlinkPrice).mockResolvedValue(2000);

    const wst = await priceFetcher.getPrice(client, `0x${'2'.repeat(40)}`, 'wstETH', 1);
    const r = await priceFetcher.getPrice(client, `0x${'3'.repeat(40)}`, 'rETH', 1);

    expect(wst.priceUsd).toBeCloseTo(2300, 6);
    expect(r.priceUsd).toBe(2000);
  });
});
