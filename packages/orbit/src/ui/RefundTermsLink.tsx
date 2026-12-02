import { PEABLE_MERCHANT_TERMS_SECTION_URLS } from '@peable.to/contracts/vocabulary/connect';
import { openHref } from '@oxy.so/bloom/hooks';
import { Text } from '@oxy.so/bloom/typography';
import { t } from '@/i18n';

export function RefundTermsLink() {
  return (
    <Text
      className="self-start underline"
      accessibilityRole="link"
      onPress={() => openHref(PEABLE_MERCHANT_TERMS_SECTION_URLS.refunds)}
    >
      {t('legal.refunds')}
    </Text>
  );
}
