/**
 * "Sign in with Oxy", as a view rather than a route.
 *
 * Rendered by `app/index.tsx` for a signed-out visitor, and by the web
 * `(tabs)` layout when a signed-out visitor lands inside the shell (a deep
 * link, a reload on `/settings`). The layout renders it IN PLACE because it
 * cannot redirect to `/`: inside the group `/` resolves to `(tabs)/index`, the
 * gate runs again, and React aborts with "Maximum update depth exceeded"
 * (error #185) — which is what `peable.to/settings` did signed out.
 *
 * On the web it is also peable.to's homepage: `SignInView.web.tsx`.
 */

import { View } from 'react-native';
import { SignInPrompt } from './SignInPrompt';

export function SignInView() {
  return (
    <View className="flex-1 bg-background items-center justify-center px-8">
      <SignInPrompt />
    </View>
  );
}
