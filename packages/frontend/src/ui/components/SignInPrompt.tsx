/**
 * The welcome words and the "Sign in with Oxy" button of the signed-out screen.
 *
 * The button is a call to action, not a bar: it stays one comfortable width
 * however wide the window is, and shrinks only when the window is narrower.
 */

import { View } from 'react-native';
import { useAuth } from '@oxy.so/services/ui/client';
import { H1, Text } from '@oxy.so/bloom/typography';
import { Button } from './Button';
import { t } from '../../i18n';

export function SignInPrompt() {
  const { signIn } = useAuth();
  return (
    <View className="w-full max-w-[420px] items-center">
      <H1 className="text-foreground text-3xl text-center mb-3">{t('onboarding.signInTitle')}</H1>
      <Text className="text-muted-foreground text-base text-center mb-8">
        {t('onboarding.signInSubtitle')}
      </Text>
      <View className="w-full max-w-[320px]">
        <Button title={t('pay.signIn')} onPress={() => void signIn()} variant="primary" size="lg" />
      </View>
    </View>
  );
}
