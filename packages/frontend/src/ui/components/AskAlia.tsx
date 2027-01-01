/**
 * AskAlia — the header button that opens the Gemies chat sheet.
 *
 * Gemies is the Oxy assistant, reached through `@gemies/sdk`. The sheet mounts only for a
 * signed-in person, because it talks to Gemies on their account; a signed-out
 * press opens the Oxy sign-in instead. `screen` says what the person is
 * looking at, so Gemies answers about that and not about wallets in general.
 */

import { useCallback, useMemo, useRef } from 'react';
import { Pressable } from 'react-native';
import { GemieChatSheet, type GemieChatSheetRef } from '@gemies/sdk';
import { GemieAvatarIcon } from '@gemies/sdk/avatar';
import { useTheme } from '@oxy.so/bloom/theme';
import { useAuth } from '@oxy.so/services/ui/client';
import { t } from '../../i18n';

interface AskAliaProps {
  /** What the person is looking at, as a short phrase (already translated). */
  screen: string;
}

export function AskAlia({ screen }: AskAliaProps) {
  const theme = useTheme();
  const { isAuthenticated, signIn } = useAuth();
  const chatRef = useRef<GemieChatSheetRef>(null);

  const welcomeSuggestions = useMemo(
    () => [
      { id: 'fairCoin', text: t('alia.suggestion.fairCoin') },
      { id: 'safety', text: t('alia.suggestion.safety') },
      { id: 'merchants', text: t('alia.suggestion.merchants') },
    ],
    [],
  );

  const handlePress = useCallback(() => {
    if (!isAuthenticated) {
      void signIn();
      return;
    }
    chatRef.current?.present();
  }, [isAuthenticated, signIn]);

  return (
    <>
      <Pressable
        onPress={handlePress}
        accessibilityRole="button"
        accessibilityLabel={t('alia.ask')}
        className="active:opacity-60"
        hitSlop={8}
      >
        <GemieAvatarIcon width={24} height={24} fill={theme.colors.text} />
      </Pressable>
      {isAuthenticated && (
        <GemieChatSheet
          ref={chatRef}
          clientContext={t('alia.clientContext', { screen })}
          welcomeSuggestions={welcomeSuggestions}
        />
      )}
    </>
  );
}
