import { useEffect, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import type { Account } from '@peable.to/shared-types';
import { mountEmbeddedAccount } from '@peable.to/sdk/connect';
import type { AccountSessionComponent } from '@peable.to/contracts/vocabulary/connect';
import { Button } from '@oxy.so/bloom/button';
import { Text } from '@oxy.so/bloom/typography';
import { dashboardApi } from '@/api/client';
import type { DashboardScope } from '@/api/dashboard';
import { t } from '@/i18n';
import { moneyKeys } from './useMoney';

export function EmbeddedAccount({ account, scope }: { account: Account; scope: DashboardScope }) {
  const container = useRef<HTMLDivElement>(null);
  const queryClient = useQueryClient();
  const [attempt, setAttempt] = useState(0);
  const [failed, setFailed] = useState(false);
  const needsOnboarding = !account.charges_enabled || account.requirements.currently_due.length > 0;
  const { applicationId, environment } = scope;
  // biome-ignore lint/correctness/useExhaustiveDependencies: A retry needs a fresh account session.
  useEffect(() => {
    const target = container.current;
    if (!target) return;
    let active = true;
    const scoped = { applicationId, environment };
    const components: AccountSessionComponent[] = ['notification_banner'];
    components.push(needsOnboarding ? 'account_onboarding' : 'account_management');
    const onError = () => {
      if (active) setFailed(true);
    };
    const mounted = mountEmbeddedAccount(target, {
      account: account.id,
      components,
      createSession: (requested) =>
        dashboardApi.account.createSession(scoped, { components: requested }),
      onOnboardingExit: () => {
        void queryClient.invalidateQueries({ queryKey: moneyKeys.account(scoped) });
      },
      onError,
    });
    void mounted.catch(onError);
    return () => {
      active = false;
      void mounted.then(
        (embedded) => embedded.unmount(),
        () => undefined,
      );
    };
  }, [account.id, applicationId, environment, needsOnboarding, queryClient, attempt]);

  return (
    <>
      {failed && (
        <>
          <Text>{t('error.generic')}</Text>
          <Button
            onPress={() => {
              setFailed(false);
              setAttempt((previous) => previous + 1);
            }}
          >
            {t('state.failure.retry')}
          </Button>
        </>
      )}
      <div ref={container} />
    </>
  );
}
