import type { Account } from '@peable.to/shared-types';
import { Text } from '@oxy.so/bloom/typography';
import type { DashboardScope } from '@/api/dashboard';
import { t } from '@/i18n';

/** Connect's embedded components run on the web. */
export function EmbeddedAccount(_: { account: Account; scope: DashboardScope }) {
  return <Text>{t('account.terms.unavailable')}</Text>;
}
