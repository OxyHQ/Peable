import { PEABLE_MERCHANT_TERMS_VERSION } from '@peable.to/contracts/vocabulary/connect';

export function testAcceptance() {
  return {
    accepted: true as const,
    date: Math.floor(Date.now() / 1000),
    terms_version: PEABLE_MERCHANT_TERMS_VERSION,
  };
}
