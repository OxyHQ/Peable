/** The welcome words and the "Sign in with Oxy" button of the signed-out screen. */

import { View } from 'react-native';
import { useAuth } from '@oxy.so/services/ui/client';
import { H1, Text } from '@oxy.so/bloom/typography';
import { Button } from './Button';
import { t } from '../../i18n';

export function SignInPrompt() {
  const { signIn } = useAuth();
  return (
    <View className="w-full items-center">
      <H1 className="text-foreground text-2xl text-center mb-3">{t('onboarding.signInTitle')}</H1>
      <Text className="text-muted-foreground text-base text-center mb-8">
        {t('onboarding.signInSubtitle')}
      </Text>
      <View className="w-full">
        <Button title={t('pay.signIn')} onPress={() => void signIn()} variant="primary" size="lg" />
      </View>
    </View>
  );
}
