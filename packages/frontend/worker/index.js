/**
 * Pages Advanced Mode (`_routes.json` sends this Worker every request): assets
 * come from the binding, and this Worker owns their cache policy and what the
 * HTML says (`seo.ts`).
 *
 * Everything the Expo export writes under `/_expo/static/` is named by a hash of
 * its bytes (`entry-<32 hex>.js`, `<name>-<32 hex>.css`), so a browser keeps it
 * for a year and never asks again; without this the zone's 4-hour browser TTL
 * made a returning visitor revalidate every one. Entry files (`index.html`,
 * `public/`) are not hashed and keep the asset server's default.
 *
 * The asset server answers any name it does not have with the `index.html` shell
 * and a 200. Under a hashed name (an old tab asking for the last release's chunk)
 * that is a 404 that nothing keeps, never HTML a year-long cache would pin; under
 * any other it is a document, and `renderDocument` gives it the status and head
 * of its path.
 */
import { DOCS_URL } from '../src/i18n/landing-copy';
import { renderDocument } from './seo';

/**
 * What peable.to keeps no page of, because oxy.so does: the legal pages and the
 * documentation, which the top bar of `/` links to directly. A trailing slash is
 * the same path.
 */
const OXY_REDIRECTS = {
  '/terms': 'https://oxy.so/transparency/legal/terms/',
  '/privacy': 'https://oxy.so/transparency/legal/privacy/',
  '/docs': DOCS_URL,
};

const HASHED_PREFIX = '/_expo/static/';
const IMMUTABLE = 'public, max-age=31536000, immutable';

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    // 301 redirect for pages hosted on oxy.so (peable.to only, GET/HEAD).
    if (url.hostname === 'peable.to' && (request.method === 'GET' || request.method === 'HEAD')) {
      const location = OXY_REDIRECTS[url.pathname.replace(/(?!^)\/$/, '')];
      if (location) return new Response(null, { status: 301, headers: { Location: location } });
    }
    const response = await env.ASSETS.fetch(request);
    const isHtml = (response.headers.get('content-type') ?? '').startsWith('text/html');
    if (!url.pathname.startsWith(HASHED_PREFIX)) {
      // `.well-known` answers stay the asset server's: verifiers read them, not people.
      const isDocument =
        isHtml && response.status === 200 && !url.pathname.startsWith('/.well-known/');
      return isDocument ? renderDocument(response, url) : response;
    }
    if (isHtml) {
      return new Response('Not found', {
        status: 404,
        headers: { 'cache-control': 'no-store', 'content-type': 'text/plain' },
      });
    }
    if (response.status !== 200 && response.status !== 304) return response;
    const served = new Response(response.body, response);
    served.headers.set('Cache-Control', IMMUTABLE);
    return served;
  },
};
