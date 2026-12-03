import { View } from 'react-native';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  AdmonitionContent,
  AdmonitionIcon,
  AdmonitionRoot,
  AdmonitionRow,
  AdmonitionText,
} from '@oxy.so/bloom/admonition';
import { Button } from '@oxy.so/bloom/button';
import { openHref } from '@oxy.so/bloom/hooks';
import { toast } from '@oxy.so/bloom/toast';
import { useAuth } from '@oxy.so/services/ui/client';
import { oxyServices } from '../api/client';
import { getLocale, t } from '../i18n';
import { createTermsNoticeApi, formatEffectiveDate, isNoticeDue } from './termsNotice';

const termsNoticeApi = createTermsNoticeApi(oxyServices);

/**
 * "We're updating our Terms and Privacy Policy", under the top bar until the
 * person closes it or the new documents apply to them. Nothing is drawn while
 * Oxy is being asked, or when it cannot be.
 */
export function TermsNoticeBanner() {
  const { canUsePrivateApi, user } = useAuth();
  const queryClient = useQueryClient();
  const queryKey = ['orbit', 'terms-notice', user?.id ?? null];
  const { data: notice = null } = useQuery({
    queryKey,
    queryFn: () => termsNoticeApi.get(),
    enabled: canUsePrivateApi && Boolean(user),
  });
  const dismiss = useMutation({
    mutationFn: (version: string) => termsNoticeApi.dismiss(version),
    onSuccess: (next) => queryClient.setQueryData(queryKey, next),
    onError: () => {
      toast.error(t('error.generic'));
      void queryClient.invalidateQueries({ queryKey });
    },
  });

  if (!notice || !isNoticeDue(notice)) return null;

  return (
    <View className="px-3 pt-2 md:px-6">
      <AdmonitionRoot type="info">
        <AdmonitionRow>
          <AdmonitionIcon />
          <AdmonitionContent>
            <AdmonitionText>
              {t('shell.termsNotice.body', { date: formatEffectiveDate(notice, getLocale()) })}
            </AdmonitionText>
            <View className="flex-row flex-wrap items-center gap-x-4 gap-y-1">
              <Button
                appearance="plain"
                size="sm"
                accessibilityRole="link"
                onPress={() => openHref(notice.termsUrl)}
              >
                {t('shell.termsNotice.terms')}
              </Button>
              <Button
                appearance="plain"
                size="sm"
                accessibilityRole="link"
                onPress={() => openHref(notice.privacyUrl)}
              >
                {t('shell.termsNotice.privacy')}
              </Button>
              <Button
                appearance="subtle"
                tone="neutral"
                size="sm"
                loading={dismiss.isPending}
                onPress={() => dismiss.mutate(notice.version)}
              >
                {t('shell.termsNotice.dismiss')}
              </Button>
            </View>
          </AdmonitionContent>
        </AdmonitionRow>
      </AdmonitionRoot>
    </View>
  );
}
