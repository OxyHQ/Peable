/**
 * The ONE place peable.to's HTML is decided: which paths the app has, and what
 * each document's `<head>` (and, on `/`, its body) says before the app mounts.
 *
 * The export is a single `index.html` for every URL, so without this a crawler
 * sees one anonymous shell with status 200 for any path at all.
 */

import { parseProfileHandle } from '../src/pay/profile-handle';
import { escapeHtml, LANDING_BODY } from './landing';
import { readAppRoutes } from './route-manifest' with { type: 'macro' };

export const SITE_ORIGIN = 'https://peable.to';
const SITE_NAME = 'Peable';
export const SITE_DESCRIPTION =
  'Peable is a payments app by Oxy: a self-custodial FairCoin wallet with your Oxy identity, public profiles and receive codes. Your keys stay on your device.';

/** The `<title>` of `/`: the brand and what it is. Other routes keep the export's. */
const LANDING_TITLE = 'Peable: payments app and FairCoin wallet | Oxy';

const SOCIAL_IMAGE = `${SITE_ORIGIN}/og-image-editorial.jpg?v=6e47c88bc0`;
const SOCIAL_IMAGE_ALT =
  'A shopper holds a card reader toward a cashier beside the green Peable emblem.';

interface PageMeta {
  /** The path of the canonical URL on `SITE_ORIGIN`. */
  path: string;
  description: string;
  /** Whether a search engine should list it. Wallet screens and private links are not. */
  indexable: boolean;
}

type Params = Record<string, string | undefined>;

const ROUTES = readAppRoutes().map(({ page, pattern }) => ({ page, regex: new RegExp(pattern) }));

/**
 * A dynamic segment at the ROOT matches every one-segment URL, so it accepts
 * only what its screen accepts. `seo.test.ts` fails for one with no entry here.
 */
export const ROOT_SEGMENT_GUARDS: Record<string, (params: Params) => boolean> = {
  '/(tabs)/[username]': ({ username }) => parseProfileHandle(username) !== null,
};

/** What differs per route. Every route not named here is a screen of the wallet. */
const ROUTE_META: Record<string, (params: Params) => Partial<PageMeta>> = {
  '/index': () => ({ indexable: true }),
  '/(tabs)/index': () => ({ indexable: true }),
  '/(tabs)/[username]': ({ username }) => ({
    path: `/${username}`,
    description: `Pay ${username} with Peable: their public profile on the self-custodial FairCoin payment app by Oxy.`,
    indexable: true,
  }),
  '/pay/[intent]': () => ({ description: 'Review and approve a FairCoin payment in Peable.' }),
  '/connect/[token]': () => ({
    description: 'Get paid in FairCoin: receive your marketplace sales in your Peable wallet.',
  }),
};

function decodeParams(groups: Params = {}): Params {
  return Object.fromEntries(
    Object.entries(groups).map(([name, value]) => {
      try {
        return [name, value === undefined ? value : decodeURIComponent(value)];
      } catch {
        // A malformed escape is not a URL the app can read either.
        return [name, undefined];
      }
    }),
  );
}

/** `/(tabs)/send/` and `/send` are one screen: the canonical one has neither extra. */
function canonicalPath(pathname: string): string {
  return pathname.replace(/\/\([^/]+\)(?=\/|$)/g, '').replace(/(?!^)\/+$/, '') || '/';
}

/** The page the app renders at `pathname`, or `null` when it renders its 404. */
export function resolvePage(pathname: string): PageMeta | null {
  for (const { page, regex } of ROUTES) {
    const match = regex.exec(pathname);
    if (!match) continue;
    const params = decodeParams(match.groups);
    if (ROOT_SEGMENT_GUARDS[page]?.(params) === false) continue;
    return {
      path: canonicalPath(pathname),
      description: SITE_DESCRIPTION,
      indexable: false,
      ...ROUTE_META[page]?.(params),
    };
  }
  return null;
}

/**
 * The entity graph every Oxy product homepage declares. The Oxy node is the same
 * on all of them, and everything here points at it by `@id` only.
 */
const OXY_ORGANIZATION_ID = 'https://oxy.so/#organization';
const ORGANIZATION_ID = `${SITE_ORIGIN}/#organization`;

const JSON_LD = JSON.stringify({
  '@context': 'https://schema.org',
  '@graph': [
    {
      '@type': 'Organization',
      '@id': OXY_ORGANIZATION_ID,
      name: 'Oxy',
      legalName: 'Oxy Platforms, Inc.',
      url: 'https://oxy.so/',
    },
    {
      '@type': ['Organization', 'Brand'],
      '@id': ORGANIZATION_ID,
      name: SITE_NAME,
      alternateName: 'Peable by Oxy',
      url: `${SITE_ORIGIN}/`,
      logo: {
        '@type': 'ImageObject',
        url: `${SITE_ORIGIN}/logo-512.png`,
        width: 512,
        height: 512,
      },
      description: SITE_DESCRIPTION,
      parentOrganization: { '@id': OXY_ORGANIZATION_ID },
      sameAs: ['https://github.com/OxyHQ/Peable', 'https://oxy.so/apps/peable/'],
    },
    {
      '@type': 'WebSite',
      '@id': `${SITE_ORIGIN}/#website`,
      name: SITE_NAME,
      url: `${SITE_ORIGIN}/`,
      inLanguage: 'en',
      publisher: { '@id': ORGANIZATION_ID },
    },
    {
      '@type': 'SoftwareApplication',
      '@id': `${SITE_ORIGIN}/#app`,
      name: SITE_NAME,
      url: `${SITE_ORIGIN}/`,
      applicationCategory: 'FinanceApplication',
      operatingSystem: 'Web',
      publisher: { '@id': OXY_ORGANIZATION_ID },
      brand: { '@id': ORGANIZATION_ID },
    },
  ],
}).replace(/</g, '\\u003c');

function headTags({ path, description, indexable }: PageMeta): string {
  const robots = indexable ? '' : '\n    <meta name="robots" content="noindex" />';
  return `
    <link rel="canonical" href="${escapeHtml(`${SITE_ORIGIN}${path}`)}" />
    <meta name="description" content="${escapeHtml(description)}" />${robots}
    <script type="application/ld+json">${JSON_LD}</script>`;
}

/** Link previews of the product root only: a shared account or payment link is not it. */
const LANDING_PREVIEW = `
    <meta property="og:type" content="website" />
    <meta property="og:site_name" content="${SITE_NAME}" />
    <meta property="og:locale" content="en_US" />
    <meta property="og:title" content="${SITE_NAME}" />
    <meta property="og:description" content="${escapeHtml(SITE_DESCRIPTION)}" />
    <meta property="og:url" content="${SITE_ORIGIN}/" />
    <meta property="og:image" content="${SOCIAL_IMAGE}" />
    <meta property="og:image:type" content="image/jpeg" />
    <meta property="og:image:width" content="1200" />
    <meta property="og:image:height" content="630" />
    <meta property="og:image:alt" content="${SOCIAL_IMAGE_ALT}" />
    <meta name="twitter:card" content="summary_large_image" />
    <meta name="twitter:title" content="${SITE_NAME}" />
    <meta name="twitter:description" content="${escapeHtml(SITE_DESCRIPTION)}" />
    <meta name="twitter:image" content="${SOCIAL_IMAGE}" />
    <meta name="twitter:image:alt" content="${SOCIAL_IMAGE_ALT}" />
    <style id="seo-prerender-hide">#landing{display:none!important}</style>
    <noscript><style>#landing{display:flex!important}</style></noscript>`;

/**
 * The shell as `url` should be served: its page's head tags and a 200, or — for a
 * path the app has no route for — a 404 that still boots the app, whose own
 * not-found screen renders.
 */
export function renderDocument(shell: Response, url: URL): Response {
  const page = resolvePage(url.pathname);
  // The bare root only: `/?code=…` is a sign-in coming back, not the front page.
  const isLanding = url.pathname === '/' && !url.search;
  let rewriter = new HTMLRewriter().on('head', {
    element: (head) => {
      if (!page) {
        head.append('<meta name="robots" content="noindex" />', { html: true });
        return;
      }
      head.append(headTags(page) + (isLanding ? LANDING_PREVIEW : ''), { html: true });
    },
  });
  if (isLanding) {
    rewriter = rewriter.on('title', {
      element: (title) => {
        title.setInnerContent(LANDING_TITLE);
      },
    });
    rewriter = rewriter.on('#root', {
      element: (root) => {
        root.setInnerContent(LANDING_BODY, { html: true });
      },
    });
  }

  const headers = new Headers(shell.headers);
  // The asset server's validators describe `index.html`, not what is served here.
  headers.delete('etag');
  headers.delete('last-modified');
  headers.delete('content-length');
  if (!page) {
    headers.set('cache-control', 'no-store');
    headers.set('x-robots-tag', 'noindex');
  }
  return rewriter.transform(new Response(shell.body, { status: page ? 200 : 404, headers }));
}
