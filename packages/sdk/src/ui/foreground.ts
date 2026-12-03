import { AppState } from 'react-native';

/**
 * Calls `onReturn` each time the payer comes back to the order: the browser tab
 * turning visible, or the app becoming active. It is the only thing besides the
 * realtime push that makes the sheet read the gateway again, so a payer who
 * left (to a bank's page, to their wallet) sees where the order stands without
 * the sheet ever asking on a clock. Returns the unsubscribe.
 */
export function onReturnToForeground(onReturn: () => void): () => void {
  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    const listener = () => {
      if (document.visibilityState === 'visible') onReturn();
    };
    document.addEventListener('visibilitychange', listener);
    return () => document.removeEventListener('visibilitychange', listener);
  }
  const subscription = AppState?.addEventListener?.('change', (state) => {
    if (state === 'active') onReturn();
  });
  return () => subscription?.remove();
}
