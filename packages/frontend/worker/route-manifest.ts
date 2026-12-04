/**
 * The app's own routes, read from `app/` by Expo Router's routes-manifest builder
 * — the logic `expo export` uses for server output — so no route list is kept by
 * hand.
 *
 * BUILD TIME ONLY: import it `with { type: 'macro' }`. Bun runs it while bundling
 * (`build:edge`) or loading a test and inlines the result, so neither Node's `fs`
 * nor Expo Router reaches the Worker.
 */

import { join } from 'node:path';
import { createRoutesManifest } from '@expo/router-server/build/routes-manifest';
import requireContext from 'expo-router/build/testing-library/require-context-ponyfill';

export interface AppRoute {
  /** The route's file path without extension, e.g. `/(tabs)/[username]`. */
  page: string;
  /** Expo Router's matcher for it, as a `RegExp` source with named params. */
  pattern: string;
}

export function readAppRoutes(): AppRoute[] {
  const context = requireContext(join(import.meta.dir, '../app'), true, /\.[tj]sx?$/);
  const manifest = createRoutesManifest(context.keys(), {});
  if (!manifest) throw new Error('Expo Router found no routes under app/');
  // `htmlRoutes` is already in match order and leaves `+not-found` out.
  return manifest.htmlRoutes.map(({ page, namedRegex }) => ({ page, pattern: namedRegex }));
}
