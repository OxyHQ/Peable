/**
 * Pages Advanced Mode (`_routes.json` sends this Worker every request): assets
 * come from the binding, and this Worker owns their cache policy.
 *
 * Everything the Expo export writes under `/_expo/static/` is named by a hash of
 * its bytes (`entry-<32 hex>.js`, `<name>-<32 hex>.css`), so a browser keeps it
 * for a year and never asks again; without this the zone's 4-hour browser TTL
 * made a returning visitor revalidate every one. Entry files (`index.html`,
 * `public/`) are not hashed and keep the asset server's default.
 *
 * The asset server answers a hashed name this deploy does not have (an old tab
 * asking for the last release's chunk) with the `index.html` shell. Under that
 * name it is a 404 that nothing keeps, never HTML a year-long cache would pin.
 */
const HASHED_PREFIX = '/_expo/static/';
const IMMUTABLE = 'public, max-age=31536000, immutable';
const SOCIAL_IMAGE = 'https://peable.to/og-image-editorial.jpg?v=2';
const SOCIAL_IMAGE_ALT =
  'A shopper passes a payment card to a cashier across a pale green counter shaped like the Peable mark.';
const LANDING_PREVIEW = `
    <meta property="og:type" content="website" />
    <meta property="og:title" content="Peable" />
    <meta property="og:url" content="https://peable.to/" />
    <meta property="og:image" content="${SOCIAL_IMAGE}" />
    <meta property="og:image:type" content="image/jpeg" />
    <meta property="og:image:width" content="1200" />
    <meta property="og:image:height" content="630" />
    <meta property="og:image:alt" content="${SOCIAL_IMAGE_ALT}" />
    <meta name="twitter:card" content="summary_large_image" />
    <meta name="twitter:image" content="${SOCIAL_IMAGE}" />
    <meta name="twitter:image:alt" content="${SOCIAL_IMAGE_ALT}" />`;

export default {
  async fetch(request, env) {
    const response = await env.ASSETS.fetch(request);
    const url = new URL(request.url);
    const isHtml = (response.headers.get('content-type') ?? '').startsWith('text/html');
    // Sharing the product root and opening an account or payment link are separate surfaces.
    if (request.method === 'GET' && url.pathname === '/' && !url.search && response.ok && isHtml) {
      return new globalThis.HTMLRewriter()
        .on('head', { element: (head) => head.append(LANDING_PREVIEW, { html: true }) })
        .transform(response);
    }
    if (!url.pathname.startsWith(HASHED_PREFIX)) return response;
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
