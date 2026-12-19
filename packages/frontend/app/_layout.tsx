/**
 * Root layout for FAIRWallet.
 *
 * Theme loading strategy (same pattern as Alia):
 * 1. SplashScreen.preventAutoHideAsync() at module level
 * 2. Load persisted theme mode from async storage
 * 3. Mount BloomProvider with correct mode (applies native color scheme
 *    synchronously during render via Bloom 0.1.31)
 * 4. Hide splash screen once ready
 *
 * This ensures no flash of wrong colors on native UI chrome.
 */

import '../src/crypto-polyfill';
import '../global.css';

import { useCallback, useEffect, useRef, useState } from 'react';
import { AppState, type AppStateStatus, Platform, View } from 'react-native';
import { Stack, useRouter } from 'expo-router';
import { StatusBar } from 'expo-status-bar';
import * as SplashScreen from 'expo-splash-screen';
import { useFonts } from 'expo-font';
import * as Linking from 'expo-linking';
import * as Notifications from 'expo-notifications';
import { GestureHandlerRootView } from 'react-native-gesture-handler';
import { BottomSheetModalProvider } from '@gorhom/bottom-sheet';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { OxyProvider } from '@oxy.so/services/ui/client';
import { BloomProvider } from '@oxy.so/bloom/provider';
import { useBloomTheme } from '@oxy.so/bloom/theme';
import { OverlayInertBoundary, PortalOutlet, PortalProvider } from '@oxy.so/bloom/portal';
import { ToastOutlet } from '@oxy.so/bloom/toast';
import type { ThemeMode } from '@oxy.so/bloom/theme';
import { ImageResolverProvider } from '@oxy.so/bloom/image-resolver';
import { parseFairCoinURI } from '@fairco.in/core';
import { parsePaymentRequest, paymentRequestRouteParams } from '../src/pay/payment-request';
import { QueryClientProvider } from '@tanstack/react-query';
import { queryClient } from '../src/services/query-client';
import { oxyServices } from '../src/services/oxy-services';
import { OXY_CLIENT_ID, OXY_AUTH_REDIRECT_URI } from '../src/config';
import { useExplorerRealtime } from '../src/hooks/useExplorerRealtime';
import { useSocialReceiveResync } from '../src/hooks/useSocialReceiveResync';
import { useWalletStore } from '../src/wallet/wallet-store';
import { useWalletFollowsActingAccount } from '../src/wallet/use-wallet-follows-account';
import { useLockStore } from '../src/wallet/lock-store';
import { LockGate } from '../src/ui/components/LockGate';
import { ErrorBoundary } from '../src/ui/components/ErrorBoundary';
import { installCrashHandler } from '../src/services/crash-log';
import { getAutoLockTimeout, moveWalletItemsToOwnKeychainGroup } from '../src/storage/secure-store';
import { SUPPORTED_LANGUAGES } from '../src/i18n';
import { useLanguageStore } from '../src/i18n/store';
import { getItemAsync, setItemAsync } from '../src/storage/kv-store';
import { startTxNotifier } from '../src/services/tx-notifier';
import { startSyncNotifier } from '../src/services/sync-notifier';
import { startPushRegistration } from '../src/services/push-registration';
import { handleIncomingPush } from '../src/services/push-handler';
import { registerBackgroundSync } from '../src/services/background-sync';

// Oxy resolves which language the app shows — the signed-in account's
// primary locale, or the device/guest locale when signed out — and reports
// it through `OxyProvider`'s `language` config below. Only the locales this
// app actually ships a translation catalog for (`translated: true`) may be
// declared "supported"; anything else would make Oxy resolve to a language
// this app can't render, so it falls back to `DEFAULT_LANGUAGE` instead.
const TRANSLATED_LANGUAGE_CODES = SUPPORTED_LANGUAGES.filter((lang) => lang.translated).map(
  (lang) => lang.code,
);
const DEFAULT_LANGUAGE = 'en';

// Capture uncaught JS errors before anything else runs, so a crash during the
// module-scope startup below is still recorded.
installCrashHandler();

// iOS: move this app's keychain items (imported wallets' phrases, cached seeds,
// the PIN record) out of the group every Oxy app can read, and out of the wallet
// group an earlier build used, into this app's own group (oxy ADR 0062 D6).
// Fire-and-forget; whatever cannot move now stays readable and moves on a later
// launch.
if (Platform.OS === 'ios') {
  void moveWalletItemsToOwnKeychainGroup();
}

// Start watching wallet transactions for incoming-payment alerts. Must run
// before any wallet state is hydrated so the subscriber sees every new tx
// beyond the initial snapshot.
startTxNotifier();

// Mirror sync progress into an ongoing notification while the wallet syncs.
startSyncNotifier();

// Keep the background-notification subscription in sync with the wallet + prefs
// (registers the watch-only xpub when the user enables payment notifications).
// No-op on web/electron and until the user opts in. Safe at module scope: the
// native modules it needs are required lazily inside the call.
startPushRegistration();

// Best-effort background task registration for wake-up payment alerts.
// Safe on platforms that don't support background tasks (web / electron).
void registerBackgroundSync();

// Prevent splash from auto-hiding — we hide it manually after loading
SplashScreen.preventAutoHideAsync().catch(() => {
  // Ignore if activity not available yet (Android dev client reload)
});

const THEME_MODE_KEY = 'fairwallet_theme_mode';

// Read the persisted theme at module scope, alongside `languageInitPromise`, so
// the storage round-trip is already in flight before the first render instead of
// being kicked off from inside it (a render-phase side effect that React 19
// rejects with "state update on a component that hasn't mounted yet").
const themeModePromise = getItemAsync(THEME_MODE_KEY).catch(() => null);

// ---------------------------------------------------------------------------
// Hooks
// ---------------------------------------------------------------------------

function useDeepLinkHandler() {
  const router = useRouter();
  const initialized = useWalletStore((s) => s.initialized);
  const locked = useLockStore((s) => s.locked);
  const queueDeepLink = useLockStore((s) => s.queueDeepLink);
  const consumePendingDeepLink = useLockStore((s) => s.consumePendingDeepLink);

  const navigateFromUrl = useCallback(
    (url: string) => {
      // An `peable://pay?...` request routes to the approve-pay screen. Parse +
      // validate here so we only ever push the approve screen for a well-formed
      // request; the screen re-derives the same fields from its route params.
      const payment = parsePaymentRequest(url);
      if (payment) {
        router.push({
          pathname: '/pay/[intent]',
          params: paymentRequestRouteParams(payment),
        });
        return;
      }
      const parsed = parseFairCoinURI(url);
      if (parsed) {
        router.push({
          pathname: '/(tabs)/send',
          params: { address: parsed.address, amount: parsed.amount ?? '' },
        });
      }
    },
    [router],
  );

  const handleDeepLink = useCallback(
    (event: { url: string }) => {
      if (!event.url) return;
      // Never navigate into an authenticated screen while locked or before the
      // wallet is initialized (review finding C1). N-10: instead of dropping
      // the URL, queue it on the lock store so the unlock path can replay
      // it — losing a `faircoin:` payment URI just because the app was
      // locked is poor UX.
      if (!initialized || locked) {
        queueDeepLink(event.url);
        return;
      }
      navigateFromUrl(event.url);
    },
    [initialized, locked, queueDeepLink, navigateFromUrl],
  );

  // Register the URL listener in an effect with proper teardown (review finding
  // M6: the previous ref-in-render registration never removed the listener,
  // leaking a subscription on every remount).
  useEffect(() => {
    const subscription = Linking.addEventListener('url', handleDeepLink);
    let cancelled = false;
    Linking.getInitialURL().then((url) => {
      if (url && !cancelled) handleDeepLink({ url });
    });
    return () => {
      cancelled = true;
      subscription.remove();
    };
  }, [handleDeepLink]);

  // N-10: once the app becomes both initialized AND unlocked, replay any
  // deep link captured while we were locked. The 5-minute freshness window
  // (default in `consumePendingDeepLink`) avoids replaying a URL that's
  // been sitting around since a previous session.
  useEffect(() => {
    if (!initialized || locked) return;
    const pending = consumePendingDeepLink();
    if (pending) navigateFromUrl(pending);
  }, [initialized, locked, consumePendingDeepLink, navigateFromUrl]);
}

/**
 * Route a silent payment push to the on-device handler. The server sends a
 * data-only push carrying `{ txid, event }` (never an amount, spec §4.2); this
 * listener wakes the handler, which syncs the txid and posts a LOCAL
 * notification with the amount composed on-device.
 *
 * Our own local notifications (received / sent / sync) carry no `txid`, so the
 * guard below skips them — this only acts on server pushes.
 */
function usePushNotificationHandler() {
  useEffect(() => {
    const subscription = Notifications.addNotificationReceivedListener((notification) => {
      const data = notification.request.content.data;
      const txid = data?.txid;
      if (typeof txid !== 'string' || txid.length === 0) return;
      const event = typeof data?.event === 'string' ? data.event : 'incoming_confirmed';
      void handleIncomingPush({ txid, event });
    });
    return () => {
      subscription.remove();
    };
  }, []);
}

function useAutoLock() {
  const initialized = useWalletStore((s) => s.initialized);
  const lockWallet = useWalletStore((s) => s.lockWallet);
  const lock = useLockStore((s) => s.lock);
  const backgroundTime = useRef<number | null>(null);

  const handleStateChange = useCallback(
    (state: AppStateStatus) => {
      if (!initialized) return;
      if (state === 'background' || state === 'inactive') {
        backgroundTime.current = Date.now();
      } else if (state === 'active' && backgroundTime.current !== null) {
        const elapsed = Date.now() - backgroundTime.current;
        backgroundTime.current = null;
        getAutoLockTimeout().then((min) => {
          // Re-lock via the lock store so the overlay covers every screen, not
          // just by navigating to a route the user could swipe away from.
          if (elapsed > min * 60_000) {
            lock();
            // Zeroize cached private keys and stop SPV while locked (M1). The
            // lock overlay's unlock path re-initializes the wallet on a correct
            // PIN, so this is non-destructive.
            lockWallet();
          }
        });
      }
    },
    [initialized, lock, lockWallet],
  );

  // Attach the AppState listener in an effect with teardown (review finding M6).
  useEffect(() => {
    const subscription = AppState.addEventListener('change', handleStateChange);
    return () => {
      subscription.remove();
    };
  }, [handleStateChange]);
}

// ---------------------------------------------------------------------------
// Root layout
// ---------------------------------------------------------------------------

export default function RootLayout() {
  useDeepLinkHandler();
  useAutoLock();
  usePushNotificationHandler();

  const [fontsLoaded] = useFonts({
    'Phudu-Light': require('../assets/fonts/Phudu-Light.ttf'),
    'Phudu-Regular': require('../assets/fonts/Phudu-Regular.ttf'),
    'Phudu-Bold': require('../assets/fonts/Phudu-Bold.ttf'),
    'Phudu-Black': require('../assets/fonts/Phudu-Black.ttf'),
  });

  const [mode, setMode] = useState<ThemeMode>('dark');
  const [themeReady, setThemeReady] = useState(false);
  const [languageReady, setLanguageReady] = useState(false);
  const language = useLanguageStore((s) => s.language);

  useEffect(() => {
    let active = true;
    themeModePromise.then((stored) => {
      if (!active) return;
      if (stored === 'light' || stored === 'dark' || stored === 'system') {
        setMode(stored);
      }
      setThemeReady(true);
    });
    return () => {
      active = false;
    };
  }, []);

  const handleModeChange = useCallback((next: ThemeMode) => {
    setMode(next);
    setItemAsync(THEME_MODE_KEY, next);
  }, []);

  // `OxyProvider`'s `language` config — see the module-level comment above
  // `TRANSLATED_LANGUAGE_CODES`. `onChange` is how Oxy tells this app which
  // locale to show; it flows into the reactive store, which `AppContent`
  // below remounts on via `key={language}`. Both handlers flip
  // `languageReady` so splash-hide waits for Oxy's first resolution — success
  // or failure — the same way it previously waited on the local
  // `initLanguage()` bootstrap this replaces.
  const handleLanguageChange = useCallback(async (locale: string) => {
    await useLanguageStore.getState().setLanguage(locale);
    setLanguageReady(true);
  }, []);

  const handleLanguageError = useCallback((error: unknown, locale: string) => {
    console.warn('Failed to follow the Oxy-resolved language', error, locale);
    setLanguageReady(true);
  }, []);

  return (
    <GestureHandlerRootView style={{ flex: 1 }}>
      {/* No KeyboardProvider here: OxyProvider mounts the one. A second one above it
          took the native keyboard events, so every keyboard hook under OxyProvider read
          a closed keyboard. */}
      <SafeAreaProvider>
        <BloomProvider
          locale={language}
          mode={mode}
          colorPreset="blue"
          onModeChange={handleModeChange}
          fonts={false}
        >
          <OxyProvider
            oxyServices={oxyServices}
            clientId={OXY_CLIENT_ID}
            authRedirectUri={OXY_AUTH_REDIRECT_URI}
            storageKeyPrefix="peable"
            language={{
              supportedLocales: TRANSLATED_LANGUAGE_CODES,
              fallbackLocale: DEFAULT_LANGUAGE,
              onChange: handleLanguageChange,
              onError: handleLanguageError,
            }}
          >
            {/* Services 15 mounts no query client: the wallet's own server state lives in its one client. */}
            <QueryClientProvider client={queryClient}>
              <ImageResolverProvider
                value={(id, variant) => oxyServices.assets.publicUrl(id, variant)}
              >
                <BottomSheetModalProvider>
                  {/* Native Bloom `Portal` (GemieChatSheet's BottomSheet) only
                    renders into a PortalProvider + ONE PortalOutlet. The
                    outlet comes after the content it paints over; everything
                    but the outlet sits in OverlayInertBoundary so a modal
                    surface keeps a screen reader inside it. */}
                  <PortalProvider>
                    <OverlayInertBoundary>
                      {/* Inside the theme provider so the fallback screen is themed,
                        and around AppContent so a throw in any screen is contained
                        instead of unmounting the app to a black screen. */}
                      <ErrorBoundary>
                        <AppContent
                          key={language}
                          ready={fontsLoaded && themeReady && languageReady}
                        />
                      </ErrorBoundary>
                    </OverlayInertBoundary>
                    <PortalOutlet />
                  </PortalProvider>
                  {/* Global toast outlet (Bloom + sonner-native). Sibling of the
                    app content so toasts survive the language-key remount and
                    overlay every screen. */}
                  <ToastOutlet />
                </BottomSheetModalProvider>
              </ImageResolverProvider>
            </QueryClientProvider>
          </OxyProvider>
        </BloomProvider>
      </SafeAreaProvider>
    </GestureHandlerRootView>
  );
}

function AppContent({ ready }: { ready: boolean }) {
  const { theme } = useBloomTheme();

  // Keep the Explorer realtime socket alive (foreground-gated) so the home
  // Overview's network stats tick live off the WebSocket.
  useExplorerRealtime();
  useSocialReceiveResync();

  // The open wallet is the acting account's: switching to an organization (or
  // back) closes it and lets the entry screen derive the right one.
  useWalletFollowsActingAccount();

  // Hide the splash once fonts and theme are loaded. `ready` only ever flips
  // false → true, so this runs exactly once.
  useEffect(() => {
    if (!ready) return;
    SplashScreen.hideAsync().catch(() => {
      // Already hidden, or no activity attached yet (dev-client reload).
    });
  }, [ready]);

  return (
    <View style={{ flex: 1 }}>
      <StatusBar style={theme.isDark ? 'light' : 'dark'} />
      <Stack
        screenOptions={{
          headerStyle: { backgroundColor: theme.colors.background },
          headerTintColor: theme.colors.tint,
          headerTitleStyle: { color: theme.colors.text },
          contentStyle: { backgroundColor: theme.colors.background },
          animation: 'slide_from_right',
        }}
      >
        <Stack.Screen name="index" options={{ headerShown: false }} />
        <Stack.Screen name="onboarding" options={{ headerShown: false }} />
        <Stack.Screen name="lock" options={{ headerShown: false, gestureEnabled: false }} />
        <Stack.Screen name="(tabs)" options={{ headerShown: false }} />
        <Stack.Screen name="masternode" options={{ headerShown: false, presentation: 'modal' }} />
        <Stack.Screen name="pockets" options={{ headerShown: false, presentation: 'modal' }} />
        <Stack.Screen name="contacts" options={{ headerShown: false, presentation: 'modal' }} />
        <Stack.Screen name="export-key" options={{ headerShown: false, presentation: 'modal' }} />
        <Stack.Screen name="coin-control" options={{ headerShown: false, presentation: 'modal' }} />
        <Stack.Screen name="peers" options={{ headerShown: false, presentation: 'modal' }} />
        <Stack.Screen name="chain" options={{ headerShown: false, presentation: 'modal' }} />
        <Stack.Screen
          name="notifications-settings"
          options={{ headerShown: false, presentation: 'modal' }}
        />
        <Stack.Screen name="transaction/[txid]" options={{ headerShown: false }} />
        <Stack.Screen name="pay/[intent]" options={{ headerShown: false }} />
        <Stack.Screen name="connect/[token]" options={{ headerShown: false }} />
      </Stack>
      {/* Full-screen lock overlay: covers every authenticated route while the
          app is locked so no screen can be reached behind it (finding C1). */}
      <LockGate />
    </View>
  );
}
