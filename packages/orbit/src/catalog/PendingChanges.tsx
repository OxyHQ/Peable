import { View } from 'react-native';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Button } from '@oxy.so/bloom/button';
import { toast } from '@oxy.so/bloom/toast';
import { Text } from '@oxy.so/bloom/typography';
import { useAuth } from '@oxy.so/services/ui/client';
import { dashboardApi } from '../api/client';
import type { DashboardScope } from '../api/dashboard';
import { describeError } from '../api/transport';
import { billingKeys } from '../billing/useBilling';
import { formatInstant } from '../format/time';
import { t } from '../i18n';
import { useDashboardPermissions } from '../scope/useDashboardPermissions';
import { Section } from '../ui/OrbitScreen';
import { PermissionNotice } from '../ui/states';
import { approvalBlock, describeProposal } from './proposals';
import { catalogKeys, type PendingChange, usePendingChanges } from './useCatalog';

function PendingRow({
  scope,
  change,
  userId,
}: {
  scope: DashboardScope;
  change: PendingChange;
  userId: string | null;
}) {
  const queryClient = useQueryClient();
  const { can } = useDashboardPermissions();
  const { proposal } = change;
  const block = approvalBlock(proposal, userId, can('money'));
  // Whatever the answer, the catalog and the list may have moved (an approval
  // applied, or a stale proposal expired): read them again.
  const settle = () => {
    void queryClient.invalidateQueries({ queryKey: catalogKeys.all(scope) });
    void queryClient.invalidateQueries({ queryKey: billingKeys.all(scope) });
  };
  const decide = useMutation({
    mutationFn: (decision: 'approve' | 'reject') =>
      decision === 'approve'
        ? dashboardApi.catalogChangeProposals.approve(scope, proposal.id)
        : dashboardApi.catalogChangeProposals.reject(scope, proposal.id),
    onSuccess: (decided) => {
      toast.success(
        decided.status === 'approved' ? t('catalogReview.approved') : t('catalogReview.rejected'),
      );
      settle();
    },
    onError: (error) => {
      toast.error(describeError(error, t('error.generic')));
      settle();
    },
  });
  const own = userId !== null && proposal.proposed_by === userId;
  return (
    <View className="gap-2 py-3 border-b border-border">
      <Text variant="body-2-semibold" selectable>
        {describeProposal(proposal)}
      </Text>
      <View className="flex-row flex-wrap gap-x-4 gap-y-1">
        <Text variant="caption-1-regular" className="text-muted-foreground">
          {own
            ? t('catalogReview.proposedByYou')
            : t('catalogReview.proposedBy', { user: change.proposer })}
        </Text>
        <Text variant="caption-1-regular" className="text-muted-foreground">
          {formatInstant(proposal.created)}
        </Text>
        <Text variant="caption-1-regular" className="text-muted-foreground">
          {t('catalogReview.expires', { date: formatInstant(proposal.expires_at) })}
        </Text>
        <Text variant="caption-1-regular" selectable className="text-muted-foreground font-mono">
          {proposal.id}
        </Text>
      </View>
      <View className="flex-row flex-wrap items-center gap-2">
        <Button
          appearance="solid"
          tone="accent"
          size="sm"
          loading={decide.isPending && decide.variables === 'approve'}
          disabled={block !== null || decide.isPending}
          onPress={() => decide.mutate('approve')}
        >
          {t('catalogReview.approve')}
        </Button>
        <Button
          appearance="outline"
          size="sm"
          loading={decide.isPending && decide.variables === 'reject'}
          disabled={!can('money') || decide.isPending}
          onPress={() => decide.mutate('reject')}
        >
          {t('catalogReview.reject')}
        </Button>
        {block === 'own' ? (
          <Text variant="caption-1-regular" className="text-muted-foreground">
            {t('catalogReview.ownChange')}
          </Text>
        ) : null}
      </View>
    </View>
  );
}

/**
 * The catalog changes waiting for a second person's approval (ADR 0027 D11),
 * with Approve and Reject. Drawn only when there is one: a merchant whose
 * catalog changes are not reviewed never has any.
 */
export function PendingChanges({ scope }: { scope: DashboardScope }) {
  const { user } = useAuth();
  const pending = usePendingChanges(scope);
  const changes = pending.data ?? [];
  if (changes.length === 0) return null;
  return (
    <Section title={t('catalogReview.pending')} description={t('catalogReview.pendingIntro')}>
      <PermissionNotice action="money" />
      {changes.map((change) => (
        <PendingRow
          key={change.proposal.id}
          scope={scope}
          change={change}
          userId={user?.id ?? null}
        />
      ))}
    </Section>
  );
}
