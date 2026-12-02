import { createHmac } from 'node:crypto';
import type { TosAcceptanceParams } from '@peable.to/contracts';
import { PEABLE_MERCHANT_TERMS_VERSION } from '@peable.to/contracts/vocabulary/connect';
import { config } from '../../config';
import {
  type RecordTermsAcceptanceParams,
  recordTermsAcceptance,
} from '../../db/accounts/termsAcceptanceRepository';
import type { CardConnectedAccountRow } from '../../db/accounts/connectedAccountRepository';
import type { DatabaseOrTransaction } from '../../db/postgres';

export class TermsAcceptanceRequiredError extends Error {
  constructor() {
    super(
      `Record the account holder's acceptance of terms version ${PEABLE_MERCHANT_TERMS_VERSION} before continuing.`,
    );
    this.name = 'TermsAcceptanceRequiredError';
  }
}

export type TermsEvidence = Omit<
  RecordTermsAcceptanceParams,
  'merchantId' | 'providerAccountId' | 'connectedAccountId'
>;

export function termsEvidence(
  params: TosAcceptanceParams | undefined,
  dashboard?: { readonly userId: string; readonly ip?: string; readonly userAgent?: string },
): TermsEvidence {
  const now = new Date();
  const date = dashboard ? Math.floor(now.getTime() / 1000) : params?.date;
  if (
    params?.accepted !== true ||
    params.terms_version !== PEABLE_MERCHANT_TERMS_VERSION ||
    date === undefined ||
    date <= 0 ||
    date > Math.floor(now.getTime() / 1000)
  ) {
    throw new TermsAcceptanceRequiredError();
  }
  const ip = dashboard ? dashboard.ip : params.ip;
  const userAgent = dashboard ? dashboard.userAgent : params.user_agent;
  return {
    termsVersion: params.terms_version,
    acceptedAt: new Date(date * 1000),
    ipHash:
      ip && config.ipHashSalt
        ? createHmac('sha256', config.ipHashSalt).update(ip).digest('hex')
        : null,
    userAgent: userAgent?.slice(0, 512) ?? null,
    acceptedByOxyUserId: dashboard?.userId ?? null,
    source: dashboard ? 'dashboard' : 'api',
  };
}

export async function saveTermsEvidence(
  db: DatabaseOrTransaction,
  account: CardConnectedAccountRow,
  evidence: TermsEvidence,
): Promise<CardConnectedAccountRow> {
  const { row } = await recordTermsAcceptance(db, {
    ...evidence,
    merchantId: account.merchantId,
    providerAccountId: account.providerAccountId,
    connectedAccountId: account.id,
  });
  return {
    ...account,
    tosAcceptance: {
      date: Math.floor(row.acceptedAt.getTime() / 1000),
      termsVersion: row.termsVersion,
    },
  };
}

export function assertCurrentAcceptance(account: CardConnectedAccountRow): void {
  if (account.tosAcceptance?.termsVersion !== PEABLE_MERCHANT_TERMS_VERSION) {
    throw new TermsAcceptanceRequiredError();
  }
}
