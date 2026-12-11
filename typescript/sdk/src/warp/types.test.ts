import { expect } from 'chai';

import { Token } from '../token/Token.js';
import { TokenStandard } from '../token/TokenStandard.js';

import { WarpCoreConfigSchema } from './types.js';

const SOME_TOKEN = {
  chainName: 'ethereum',
  standard: TokenStandard.EvmHypNative,
  decimals: 18,
  symbol: 'TST',
  name: 'Test',
  addressOrDenom: '0x0000000000000000000000000000000000000001',
};

describe('WarpCoreConfigSchema.options.sealevel.altAddresses', () => {
  it('accepts a config without the field', () => {
    const result = WarpCoreConfigSchema.safeParse({ tokens: [SOME_TOKEN] });
    expect(result.success, JSON.stringify(result, null, 2)).to.equal(true);
  });

  it('accepts per-chain { core, warpSpecific } entries', () => {
    const result = WarpCoreConfigSchema.safeParse({
      tokens: [SOME_TOKEN],
      options: {
        sealevel: {
          altAddresses: {
            solana: {
              core: 'CoreA1t111111111111111111111111111111111111',
              warpSpecific: ['WarpA1t111111111111111111111111111111111111'],
            },
          },
        },
      },
    });
    expect(result.success, JSON.stringify(result, null, 2)).to.equal(true);
  });

  it('rejects an empty warpSpecific array', () => {
    const result = WarpCoreConfigSchema.safeParse({
      tokens: [SOME_TOKEN],
      options: {
        sealevel: {
          altAddresses: {
            solana: {
              core: 'CoreA1t111111111111111111111111111111111111',
              warpSpecific: [],
            },
          },
        },
      },
    });
    expect(result.success).to.equal(false);
  });

  it('rejects a missing core', () => {
    const result = WarpCoreConfigSchema.safeParse({
      tokens: [SOME_TOKEN],
      options: {
        sealevel: {
          altAddresses: {
            solana: {
              warpSpecific: ['WarpA1t111111111111111111111111111111111111'],
            },
          },
        },
      },
    });
    expect(result.success).to.equal(false);
  });

  it('rejects an invalid base58 address', () => {
    const result = WarpCoreConfigSchema.safeParse({
      tokens: [SOME_TOKEN],
      options: {
        sealevel: {
          altAddresses: {
            solana: {
              core: 'x',
              warpSpecific: ['WarpA1t111111111111111111111111111111111111'],
            },
          },
        },
      },
    });
    expect(result.success).to.equal(false);
  });
});

describe('WarpCoreConfigSchema.tokens displaySymbol and displayName', () => {
  it("keeps them next to the token's own symbol and name", () => {
    const parsed = WarpCoreConfigSchema.parse({
      tokens: [{ ...SOME_TOKEN, displaySymbol: 'TST-L', displayName: 'Label' }],
    });
    const token = new Token({ ...parsed.tokens[0], connections: undefined });
    expect(token.symbol).to.equal('TST');
    expect(token.name).to.equal('Test');
    expect(token.displaySymbol).to.equal('TST-L');
    expect(token.displayName).to.equal('Label');
  });

  it('leaves them unset when the config has none', () => {
    const parsed = WarpCoreConfigSchema.parse({ tokens: [SOME_TOKEN] });
    const token = new Token({ ...parsed.tokens[0], connections: undefined });
    expect(token.displaySymbol).to.equal(undefined);
    expect(token.displayName).to.equal(undefined);
  });

  it('rejects an empty displaySymbol', () => {
    const result = WarpCoreConfigSchema.safeParse({
      tokens: [{ ...SOME_TOKEN, displaySymbol: '' }],
    });
    expect(result.success).to.equal(false);
  });
});
