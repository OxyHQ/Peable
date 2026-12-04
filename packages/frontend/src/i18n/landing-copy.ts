/**
 * The English welcome copy of a signed-out visitor, shared by the app (`t()`) and
 * the Worker, which puts it in the HTML of `/` before the app mounts
 * (`worker/seo.ts`).
 */
export const LANDING_COPY = {
  title: 'Welcome to Peable',
  subtitle: 'Sign in with your Oxy account — your money is just there.',
} as const;
