import { useState } from 'react';
import { View } from 'react-native';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { Account } from '@peable.to/shared-types';
import {
  PEABLE_APPLICATION_FEE_BPS,
  PEABLE_MERCHANT_TERMS_SECTION_URLS,
  PEABLE_MERCHANT_TERMS_URLS,
  PEABLE_MERCHANT_TERMS_VERSION,
} from '@peable.to/contracts/vocabulary/connect';
import { Checkbox } from '@oxy.so/bloom/checkbox';
import { Button } from '@oxy.so/bloom/button';
import { openHref } from '@oxy.so/bloom/hooks';
import {
  SegmentedControl,
  SegmentedControlItem,
  SegmentedControlItemText,
} from '@oxy.so/bloom/segmented-control';
import { toast } from '@oxy.so/bloom/toast';
import { Text } from '@oxy.so/bloom/typography';
import { dashboardApi } from '@/api/client';
import { isMerchantMissing, type DashboardScope } from '@/api/dashboard';
import { describeError } from '@/api/transport';
import { formatInstant } from '@/format/time';
import { t } from '@/i18n';
import {
  buildCreateAccountBody,
  type CreateAccountForm,
  EMPTY_CREATE_ACCOUNT_FORM,
} from '@/money/forms';
import {
  disabledReasonLabel,
  REQUIREMENT_GROUPS,
  requirementLabels,
  requirementsClear,
} from '@/money/requirements';
import { noAccountView } from '@/money/accountGate';
import { EmbeddedAccount } from '@/money/EmbeddedAccount';
import { moneyKeys, useAccount } from '@/money/useMoney';
import { useMerchant } from '@/merchant/useMerchant';
import { modeForEnvironment } from '@/scope/scope';
import { useDashboardPermissions } from '@/scope/useDashboardPermissions';
import { FormField } from '@/ui/FormField';
import { PermissionNotice, PageSkeleton } from '@/ui/states';
import { ErrorNotice, Field, SetupPayments, OrbitScreen, Section } from '@/ui/OrbitScreen';
import { CapabilityBadge, EnabledBadge } from '@/ui/StatusBadge';

const modeLabel = (scope: DashboardScope) =>
  t(modeForEnvironment(scope.environment) === 'live' ? 'scope.live' : 'scope.test');

const CURRENT_TERMS = { accepted: true, terms_version: PEABLE_MERCHANT_TERMS_VERSION } as const;

const MERCHANT_TERMS_LINKS = {
  ...PEABLE_MERCHANT_TERMS_URLS,
  stripe: PEABLE_MERCHANT_TERMS_SECTION_URLS.stripe,
};

function MerchantTerms({
  checked,
  onChange,
  disabled,
}: {
  checked: boolean;
  onChange: (checked: boolean) => void;
  disabled: boolean;
}) {
  return (
    <View className="gap-2">
      <Text
        className="underline"
        accessibilityRole="link"
        onPress={() => openHref(PEABLE_MERCHANT_TERMS_SECTION_URLS.fees)}
      >
        {t('account.terms.fee', { rate: String(PEABLE_APPLICATION_FEE_BPS / 100) })}
      </Text>
      <Checkbox
        checked={checked}
        onCheckedChange={(value) => onChange(value === true)}
        label={t('account.terms.accept')}
        disabled={disabled}
      />
      <View className="flex-row flex-wrap gap-3">
        {Object.entries(MERCHANT_TERMS_LINKS).map(([name, url]) => (
          <Text
            key={name}
            className="underline"
            accessibilityRole="link"
            onPress={() => openHref(url)}
          >
            {t(`account.terms.${name}`)}
          </Text>
        ))}
      </View>
    </View>
  );
}

function CreateAccount({ scope }: { scope: DashboardScope }) {
  const queryClient = useQueryClient();
  const { can } = useDashboardPermissions();
  const [form, setForm] = useState<CreateAccountForm>(EMPTY_CREATE_ACCOUNT_FORM);
  const [invalid, setInvalid] = useState(false);
  const [accepted, setAccepted] = useState(false);
  const create = useMutation({
    mutationFn: (body: Parameters<typeof dashboardApi.account.update>[1]) =>
      dashboardApi.account.update(scope, body),
    onSuccess: (account) => {
      queryClient.setQueryData(moneyKeys.account(scope), account);
      // The balance and payouts were answering "no account".
      void queryClient.invalidateQueries({ queryKey: moneyKeys.all(scope) });
      toast.success(t('account.create.created'));
    },
    onError: (error) => toast.error(describeError(error, t('error.generic'))),
  });
  const submit = () => {
    const result = buildCreateAccountBody(form);
    setInvalid(!result.ok);
    if (result.ok && accepted) create.mutate({ ...result.body, tos_acceptance: CURRENT_TERMS });
  };
  const busy = create.isPending || !can('money');
  return (
    <Section
      title={t('account.create.title')}
      description={t('account.create.intro', { mode: modeLabel(scope) })}
    >
      <PermissionNotice action="money" />
      <FormField
        label={t('account.create.country')}
        value={form.country}
        onChange={(country) => setForm((prior) => ({ ...prior, country }))}
        hint={invalid ? t('account.create.invalid.country') : t('account.create.countryHelp')}
        invalid={invalid}
        autoCapitalize="characters"
        placeholder="ES"
        disabled={busy}
      />
      <View className="gap-1.5">
        <Text variant="caption-1-medium" className="text-muted-foreground">
          {t('account.create.businessType')}
        </Text>
        <SegmentedControl<CreateAccountForm['businessType']>
          label={t('account.create.businessType')}
          type="radio"
          size="sm"
          value={form.businessType}
          disabled={busy}
          onValueChange={(businessType) => setForm((prior) => ({ ...prior, businessType }))}
        >
          <SegmentedControlItem value="company">
            <SegmentedControlItemText>{t('account.create.company')}</SegmentedControlItemText>
          </SegmentedControlItem>
          <SegmentedControlItem value="individual">
            <SegmentedControlItemText>{t('account.create.individual')}</SegmentedControlItemText>
          </SegmentedControlItem>
        </SegmentedControl>
      </View>
      <MerchantTerms checked={accepted} onChange={setAccepted} disabled={busy} />
      <View className="flex-row justify-end">
        <Button
          appearance="solid"
          tone="accent"
          loading={create.isPending}
          disabled={busy || !accepted}
          onPress={submit}
        >
          {t('account.create.submit')}
        </Button>
      </View>
    </Section>
  );
}

/** A first-party merchant has no account to open or verify: say so, and ask for nothing. */
function FirstPartyAccount() {
  return (
    <Section title={t('account.firstParty.title')}>
      <Text variant="body-2-regular">{t('account.firstParty.body')}</Text>
    </Section>
  );
}

function Onboarding({ scope, account }: { scope: DashboardScope; account: Account }) {
  const { can } = useDashboardPermissions();
  const queryClient = useQueryClient();
  const [accepted, setAccepted] = useState(false);
  const acceptance = useMutation({
    mutationFn: () => dashboardApi.account.update(scope, { tos_acceptance: CURRENT_TERMS }),
    onSuccess: (updated) => queryClient.setQueryData(moneyKeys.account(scope), updated),
    onError: (error) => toast.error(describeError(error, t('error.generic'))),
  });
  const hasAcceptedTerms = account.tos_acceptance?.terms_version === PEABLE_MERCHANT_TERMS_VERSION;
  return (
    <Section title={t('account.onboarding')} description={t('account.onboarding.help')}>
      <PermissionNotice action="money" />
      {can('money') &&
        (hasAcceptedTerms ? (
          <EmbeddedAccount scope={scope} account={account} />
        ) : (
          <>
            <MerchantTerms
              checked={accepted}
              onChange={setAccepted}
              disabled={acceptance.isPending}
            />
            <Button
              appearance="solid"
              tone="accent"
              loading={acceptance.isPending}
              disabled={!accepted}
              onPress={() => acceptance.mutate()}
            >
              {t('account.terms.continue')}
            </Button>
          </>
        ))}
    </Section>
  );
}

function RequirementList({ label, items }: { label: string; items: readonly string[] }) {
  return (
    <Field
      label={label}
      value={
        <View className="gap-1">
          {requirementLabels(items).map((item) => (
            <Text key={item} variant="body-2-regular">
              {`• ${item}`}
            </Text>
          ))}
        </View>
      }
    />
  );
}

function Requirements({ account }: { account: Account }) {
  const { requirements } = account;
  const reason = disabledReasonLabel(requirements.disabled_reason);
  return (
    <Section title={t('account.requirements')} description={t('account.requirementsIntro')}>
      {requirementsClear(requirements) ? (
        <Text variant="body-2-regular" className="text-muted-foreground">
          {t('account.requirements.allClear')}
        </Text>
      ) : (
        <View>
          {reason ? (
            <Field
              label={t('account.requirements.disabledReason')}
              value={
                <View className="gap-0.5">
                  <Text variant="body-2-semibold">{reason}</Text>
                  <Text variant="caption-1-regular" selectable className="font-mono">
                    {requirements.disabled_reason}
                  </Text>
                </View>
              }
            />
          ) : null}
          {REQUIREMENT_GROUPS.filter((group) => requirements[group].length > 0).map((group) => (
            <RequirementList
              key={group}
              label={t(`account.requirements.${group}`)}
              items={requirements[group]}
            />
          ))}
        </View>
      )}
    </Section>
  );
}

function AccountDetail({ scope, account }: { scope: DashboardScope; account: Account }) {
  const notSet = t('account.notSet');
  const profile = account.business_profile;
  return (
    <View className="gap-6">
      <Section title={t('account.status')}>
        <Field
          label={t('account.charges')}
          value={<EnabledBadge enabled={account.charges_enabled} />}
        />
        <Field
          label={t('account.payouts')}
          value={<EnabledBadge enabled={account.payouts_enabled} />}
        />
        <Field label={t('account.id')} value={account.id} mono />
        <Field label={t('account.country')} value={account.country} />
        <Field
          label={t('account.defaultCurrency')}
          value={account.default_currency?.toUpperCase() ?? notSet}
        />
        <Field
          label={t('account.lastSynced')}
          value={
            account.last_synced_at === null
              ? t('account.never')
              : formatInstant(account.last_synced_at)
          }
        />
      </Section>
      <Onboarding scope={scope} account={account} />
      <Requirements account={account} />
      <Section title={t('account.capabilities')}>
        <Field
          label={t('account.capability.card_payments')}
          value={<CapabilityBadge status={account.capabilities.card_payments} />}
        />
        <Field
          label={t('account.capability.transfers')}
          value={<CapabilityBadge status={account.capabilities.transfers} />}
        />
      </Section>
      <Section title={t('account.businessProfile')}>
        <Field label={t('account.profile.name')} value={profile.name ?? notSet} />
        <Field label={t('account.profile.url')} value={profile.url ?? notSet} />
        <Field label={t('account.profile.supportEmail')} value={profile.support_email ?? notSet} />
        <Field label={t('account.profile.supportUrl')} value={profile.support_url ?? notSet} />
        <Field
          label={t('account.profile.productDescription')}
          value={profile.product_description ?? notSet}
        />
        <Field label={t('account.profile.mcc')} value={profile.mcc ?? notSet} mono />
        <Field
          label={t('account.statementDescriptor')}
          value={account.settings.payments.statement_descriptor ?? notSet}
          mono
        />
        <Field
          label={t('account.payoutDescriptor')}
          value={account.settings.payouts.statement_descriptor ?? notSet}
          mono
        />
      </Section>
    </View>
  );
}

function AccountLoader({ scope }: { scope: DashboardScope }) {
  const query = useAccount(scope);
  // The page's own merchant probe, already cached: only a merchant with no
  // account needs it, to tell a first-party one from one that must open it.
  const merchant = useMerchant(scope);
  if (query.isPending || (query.data === null && merchant.isPending))
    return <PageSkeleton variant="form" accessibilityLabel={t('account.title')} />;
  if (query.isError) {
    if (isMerchantMissing(query.error)) return <SetupPayments environment={scope.environment} />;
    return <ErrorNotice error={query.error} onRetry={() => void query.refetch()} />;
  }
  if (query.data === null) {
    return merchant.data && noAccountView(merchant.data) === 'first_party' ? (
      <FirstPartyAccount />
    ) : (
      <CreateAccount scope={scope} />
    );
  }
  return <AccountDetail scope={scope} account={query.data} />;
}

export default function AccountScreen() {
  return (
    <OrbitScreen title={t('account.title')} description={t('account.description')}>
      {({ scope }) => (
        // Keyed by scope so a mode switch reads that mode's account, never this one.
        <AccountLoader key={`${scope.applicationId}:${scope.environment}`} scope={scope} />
      )}
    </OrbitScreen>
  );
}
