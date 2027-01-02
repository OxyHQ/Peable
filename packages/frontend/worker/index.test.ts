import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { readAppRoutes } from './route-manifest';
import { resolvePage, ROOT_SEGMENT_GUARDS, SITE_DESCRIPTION } from './seo';

// A string, as in `scripts/edge-worker.test.ts`: the entry is the plain JS that `build:edge` bundles.
const ENTRY: string = './index.js';
const { default: worker } = await import(ENTRY);

const SHELL =
  '<!doctype html><html><head><title>Peable</title></head><body><div id="root"></div></body></html>';
const publicFile = (name: string) => readFileSync(join(import.meta.dir, '../public', name), 'utf8');

/** The asset server: the file it has, or — for every other path — the shell and a 200. */
const assets = (response: Response) => ({ ASSETS: { fetch: async () => response } });
const shell = () =>
  new Response(SHELL, {
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'public, max-age=0, must-revalidate',
      ETag: '"abc"',
    },
  });

async function serve(path: string) {
  const response = await worker.fetch(new Request(`https://peable.to${path}`), assets(shell()));
  return { response, html: await response.text() };
}

const ROUTES = [
  '/',
  '/?code=abc&state=xyz',
  '/send',
  '/send/',
  '/send?address=fabc&amount=1',
  '/receive',
  '/settings',
  '/map',
  '/(tabs)/send',
  '/chain',
  '/coin-control',
  '/contacts',
  '/export-key',
  '/lock',
  '/masternode',
  '/notifications-settings',
  '/pockets',
  '/peers',
  '/peers/add',
  '/onboarding/pin-setup',
  '/transaction/0123abcd',
  '/pay/pi_0123456789abcdef01234567',
  '/connect/some-onboarding_token.v1',
  '/@john',
  '/%40john',
  '/@Nate_99/',
];

const UNKNOWN = [
  '/zzz-not-a-route-404',
  '/pricing',
  '/john',
  '/@',
  '/@ab',
  '/@john/extra',
  '/@has%20space',
  '/%E0%A4%A',
  '/pay',
  '/connect',
  '/transaction',
  '/onboarding',
  '/pay/a/b',
  '/send/extra',
  '/missing.png',
  '/assets/does-not-exist.png',
  '/sw.js',
  '/+not-found',
];

describe('redirects', () => {
  for (const [path, location] of [
    ['/terms', 'https://oxy.so/transparency/legal/terms/'],
    ['/terms/', 'https://oxy.so/transparency/legal/terms/'],
    ['/privacy', 'https://oxy.so/transparency/legal/privacy/'],
    ['/privacy/', 'https://oxy.so/transparency/legal/privacy/'],
    ['/docs', 'https://oxy.so/developers/docs/peable/'],
    ['/docs/', 'https://oxy.so/developers/docs/peable/'],
  ] as const) {
    test(`GET ${path} is a 301 to ${location}`, async () => {
      const response = await worker.fetch(new Request(`https://peable.to${path}`), assets(shell()));
      expect(response.status).toBe(301);
      expect(response.headers.get('location')).toBe(location);
    });

    test(`HEAD ${path} is a 301 to ${location}`, async () => {
      const response = await worker.fetch(
        new Request(`https://peable.to${path}`, { method: 'HEAD' }),
        assets(shell()),
      );
      expect(response.status).toBe(301);
      expect(response.headers.get('location')).toBe(location);
    });
  }

  test('POST /terms is not redirected', async () => {
    const response = await worker.fetch(
      new Request('https://peable.to/terms', { method: 'POST' }),
      assets(shell()),
    );
    expect(response.status).not.toBe(301);
    expect(response.headers.get('location')).toBeNull();
  });

  test('POST /docs is not redirected', async () => {
    const response = await worker.fetch(
      new Request('https://peable.to/docs', { method: 'POST' }),
      assets(shell()),
    );
    expect(response.headers.get('location')).toBeNull();
  });

  test('only /docs itself is redirected, not pages under it', async () => {
    const response = await worker.fetch(
      new Request('https://peable.to/docs/anything'),
      assets(shell()),
    );
    expect(response.status).toBe(404);
  });

  test('POST /privacy is not redirected', async () => {
    const response = await worker.fetch(
      new Request('https://peable.to/privacy', { method: 'POST' }),
      assets(shell()),
    );
    expect(response.status).not.toBe(301);
    expect(response.headers.get('location')).toBeNull();
  });

  test('redirect on a different hostname is unchanged', async () => {
    const response = await worker.fetch(
      new Request('https://api.peable.to/terms'),
      assets(shell()),
    );
    expect(response.status).not.toBe(301);
  });
});

describe('status', () => {
  test.each(ROUTES)('%s is a page of the app', async (path) => {
    const { response, html } = await serve(path);
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('public, max-age=0, must-revalidate');
    expect(response.headers.get('etag')).toBeNull();
    expect(html).toContain('rel="canonical"');
  });

  test.each(UNKNOWN)('%s is a 404 that still boots the app', async (path) => {
    const { response, html } = await serve(path);
    expect(response.status).toBe(404);
    expect(response.headers.get('content-type')).toStartWith('text/html');
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('x-robots-tag')).toBe('noindex');
    expect(html).toContain('<meta name="robots" content="noindex" />');
    expect(html).toContain('<div id="root"></div>');
    expect(html).not.toContain('rel="canonical"');
  });

  test('every screen file under app/ is reachable', () => {
    const app = join(import.meta.dir, '../app');
    const screens = (readdirSync(app, { recursive: true }) as string[]).filter(
      (file) => file.endsWith('.tsx') && !/(^|\/)(_layout|\+not-found)\.tsx$/.test(file),
    );
    expect(screens.length).toBeGreaterThan(0);
    for (const file of screens) {
      const path = `/${file}`
        .replace(/(\.web)?\.tsx$/, '')
        .replace(/\[username\]/, '@john')
        .replace(/\[\w+\]/g, 'sample')
        .replace(/\/\([^/]+\)/g, '')
        .replace(/\/index$/, '');
      expect(resolvePage(path || '/'), file).not.toBeNull();
    }
  });

  test('a dynamic segment at the root cannot swallow unknown paths', () => {
    const atRoot = readAppRoutes()
      .map((route) => route.page)
      .filter((page) => page.replace(/\/\([^/]+\)/g, '').startsWith('/['));
    expect(atRoot).toEqual(Object.keys(ROOT_SEGMENT_GUARDS));
  });
});

describe('head', () => {
  const canonical = (path: string) => `<link rel="canonical" href="https://peable.to${path}" />`;

  test('the canonical URL is the own domain and path, without query or group', async () => {
    for (const [path, expected] of [
      ['/', '/'],
      ['/?code=abc', '/'],
      ['/send/?amount=1', '/send'],
      ['/(tabs)/send', '/send'],
      ['/(tabs)', '/'],
      ['/%40john', '/@john'],
    ] as const) {
      expect((await serve(path)).html).toContain(canonical(expected));
    }
  });

  test('a path cannot break out of the attribute it is written into', async () => {
    const { html } = await serve('/pay/a"><script>x&y');
    expect(html).not.toContain('<script>x');
    expect(html).toContain(canonical('/pay/a%22%3E%3Cscript%3Ex&amp;y'));
  });

  test('one description each, and public pages have their own', async () => {
    const descriptions = new Set<string>();
    for (const path of ['/', '/@john', '/@jane']) {
      const { html } = await serve(path);
      const found = [...html.matchAll(/<meta name="description" content="([^"]*)"/g)];
      expect(found).toHaveLength(1);
      descriptions.add(found[0]?.[1] ?? '');
      expect(html).not.toContain('name="robots"');
    }
    expect(descriptions.size).toBe(3);
  });

  test('wallet screens and private links are not indexed', async () => {
    for (const path of ['/send', '/settings', '/pay/x', '/connect/x', '/transaction/x']) {
      expect((await serve(path)).html).toContain('<meta name="robots" content="noindex" />');
    }
  });

  test('the JSON-LD graph is the shared Oxy entity pattern', async () => {
    const { html } = await serve('/');
    const json = html.match(/<script type="application\/ld\+json">(.*?)<\/script>/)?.[1] ?? '';
    const [oxy, organization, website, app] = JSON.parse(json)['@graph'];
    expect(oxy).toEqual({
      '@type': 'Organization',
      '@id': 'https://oxy.so/#organization',
      name: 'Oxy',
      legalName: 'Oxy Platforms, Inc.',
      url: 'https://oxy.so/',
    });
    expect(organization).toEqual({
      '@type': ['Organization', 'Brand'],
      '@id': 'https://peable.to/#organization',
      name: 'Peable',
      alternateName: 'Peable by Oxy',
      url: 'https://peable.to/',
      logo: {
        '@type': 'ImageObject',
        url: 'https://peable.to/logo-512.png',
        width: 512,
        height: 512,
      },
      description: SITE_DESCRIPTION,
      parentOrganization: { '@id': 'https://oxy.so/#organization' },
      sameAs: ['https://github.com/OxyHQ/Peable', 'https://oxy.so/apps/peable/'],
    });
    expect(website).toEqual({
      '@type': 'WebSite',
      '@id': 'https://peable.to/#website',
      name: 'Peable',
      url: 'https://peable.to/',
      inLanguage: 'en',
      publisher: { '@id': 'https://peable.to/#organization' },
    });
    expect(app).toEqual({
      '@type': 'SoftwareApplication',
      '@id': 'https://peable.to/#app',
      name: 'Peable',
      url: 'https://peable.to/',
      applicationCategory: 'FinanceApplication',
      operatingSystem: 'Web',
      publisher: { '@id': 'https://oxy.so/#organization' },
      brand: { '@id': 'https://peable.to/#organization' },
    });
  });

  test('the logo the JSON-LD names is a 512px PNG the site ships', () => {
    const png = readFileSync(join(import.meta.dir, '../public/logo-512.png'));
    expect(png.subarray(1, 4).toString()).toBe('PNG');
    expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([512, 512]);
  });

  test('only the homepage says what Peable is in its title', async () => {
    expect((await serve('/')).html).toContain(
      '<title>Peable: payments app and FairCoin wallet | Oxy</title>',
    );
    for (const path of ['/?token=sample', '/send', '/@john']) {
      expect((await serve(path)).html).toContain('<title>Peable</title>');
    }
  });

  test('the landing head hides the prerender for JS users but shows it without JS', async () => {
    const { html } = await serve('/');
    // The hide style must appear before <body> in <head>
    const headEnd = html.indexOf('</head>');
    const hideStyle = html.indexOf('id="seo-prerender-hide"');
    const noscriptStyle = html.indexOf('<noscript><style>#landing');
    expect(hideStyle).toBeGreaterThan(-1);
    expect(noscriptStyle).toBeGreaterThan(-1);
    expect(hideStyle).toBeLessThan(headEnd);
    expect(noscriptStyle).toBeLessThan(headEnd);
    // The prerender element still exists (for crawlers / no-js)
    expect(html).toContain('<div id="landing">');
    // Non-landing routes must NOT have the hide style
    for (const path of ['/send', '/@john', '/pay/example']) {
      const other = (await serve(path)).html;
      expect(other).not.toContain('seo-prerender-hide');
    }
  });

  const landingOf = (html: string) =>
    (html.match(/<div id="landing">.*<\/div>/s)?.[0] ?? '').replace(/<style>.*?<\/style>/s, '');
  const textOf = (html: string) =>
    html
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();

  test('the landing says what Peable is in question sections under its one h1', async () => {
    const { html } = await serve('/');
    expect(html.match(/<h1[ >]/g)).toHaveLength(1);
    const landing = landingOf(html);
    expect(textOf(landing).length).toBeGreaterThanOrEqual(3000);
    expect(landing).toContain('<h2>What is Peable?</h2>');
    expect(landing).toContain('<h2>Is Peable self-custodial?</h2>');
    expect(landing).toContain('<h2>Which platforms does Peable run on?</h2>');
    const sections = landing.match(/<section>.*<\/section>/s)?.[0] ?? '';
    const words = textOf(sections).split(' ').length;
    expect(words).toBeGreaterThanOrEqual(300);
    expect(words).toBeLessThanOrEqual(500);
  });

  test('the landing has a top bar whose every link goes to a page or an anchor that exists', async () => {
    const { html } = await serve('/');
    const landing = landingOf(html);
    const bar = landing.match(/<nav class="bar">.*?<\/nav>/s)?.[0] ?? '';
    expect(bar).toContain('<a href="https://oxy.so/developers/docs/peable/">Docs</a>');
    expect(bar).toContain('<a href="#faq">FAQ</a>');
    expect(bar).toContain('<a href="https://orbit.peable.to">For businesses</a>');
    // The FAQ the bar and the cue under the first screen point at is there.
    expect(landing).toContain('<div id="faq">');
    expect(landing).toContain('<a class="more" href="#faq">Frequently asked questions');
    // Nothing in the bar points at a page peable.to does not have.
    expect(bar).not.toMatch(/href="\/(pricing|docs)/);
  });

  test('the landing has a footer naming Oxy, its terms and the source code', async () => {
    const { html } = await serve('/');
    const footer = landingOf(html).match(/<footer>.*<\/footer>/s)?.[0] ?? '';
    expect(footer).toContain('Peable is made by <a href="https://oxy.so/">Oxy</a>.');
    expect(footer).toContain('<a href="https://oxy.so/">Built by Oxy</a>');
    expect(footer).toContain('<a href="https://mention.org/">Mention</a>');
    for (const [name, href] of [
      ['Privacy', 'https://oxy.so/transparency/legal/privacy/'],
      ['Consumer Health Data Privacy', 'https://oxy.so/transparency/legal/health-privacy/'],
      ['Terms', 'https://oxy.so/transparency/legal/terms/'],
      ['Source code', 'https://github.com/OxyHQ/Peable'],
    ]) {
      expect(footer).toContain(`<a href="${href}">${name}</a>`);
    }
  });

  test('the social preview is complete for Open Graph and Twitter', async () => {
    const { html } = await serve('/');
    for (const tag of ['site_name', 'locale', 'type', 'title', 'description', 'url', 'image']) {
      expect(html).toContain(`property="og:${tag}" content="`);
    }
    for (const tag of ['card', 'title', 'description', 'image', 'image:alt']) {
      expect(html).toContain(`name="twitter:${tag}" content="`);
    }
  });

  test('only the bare product root has the social preview and the welcome block', async () => {
    const { html } = await serve('/');
    expect(html).toContain(
      'property="og:image" content="https://peable.to/og-image-editorial.jpg?v=6e47c88bc0"',
    );
    expect(html).toContain('<h1>Peable, the payments app by Oxy</h1>');
    expect(html.indexOf('<h1>')).toBeGreaterThan(html.indexOf('<div id="root">'));
    for (const path of ['/?token=sample', '/send', '/@john', '/pay/example']) {
      const other = (await serve(path)).html;
      expect(other).not.toContain('og:image');
      expect(other).toContain('<div id="root"></div>');
    }
  });
});

describe('files', () => {
  test('everything the sitemap lists is an indexable page', () => {
    const listed = [...publicFile('sitemap.xml').matchAll(/<loc>(.*?)<\/loc>/g)].map(
      (match) => new URL(match[1] ?? ''),
    );
    expect(listed.length).toBeGreaterThan(0);
    for (const url of listed) {
      expect(url.origin).toBe('https://peable.to');
      expect(resolvePage(url.pathname)?.indexable).toBe(true);
    }
  });

  test('every sitemap URL has a date it last changed', () => {
    const entries = publicFile('sitemap.xml').match(/<url>.*?<\/url>/gs) ?? [];
    expect(entries.length).toBeGreaterThan(0);
    for (const entry of entries) {
      const lastmod = entry.match(/<lastmod>(\d{4}-\d{2}-\d{2})<\/lastmod>/)?.[1] ?? '';
      expect(Date.parse(lastmod)).toBeLessThanOrEqual(Date.now());
    }
  });

  /** Each `User-agent` group of the file with its rules. */
  const robotsGroups = () =>
    publicFile('robots.txt')
      .split(/\n\s*\n/)
      .map((group) => ({
        agents: [...group.matchAll(/^User-agent: (.+)$/gm)].map((match) => match[1]),
        rules: [...group.matchAll(/^(Allow|Disallow): .*$/gm)].map((match) => match[0]),
      }))
      .filter((group) => group.agents.length > 0);

  test('robots.txt refuses training crawlers and nobody else', () => {
    const refused = robotsGroups()
      .filter((group) => group.rules.includes('Disallow: /'))
      .flatMap((group) => group.agents);
    expect([...new Set(refused)].sort()).toEqual(
      [
        'Amazonbot',
        'Applebot-Extended',
        'AwarioRssBot',
        'AwarioSmartBot',
        'BorderxBot',
        'Bytespider',
        'CCBot',
        'CitibotSiteCrawler',
        'Claude-Web',
        'ClaudeBot',
        'Cotoyogi',
        'Diffbot',
        'FishBot',
        'GPTBot',
        'Google-CloudVertexBot',
        'GoogleOther',
        'ICC-Crawler',
        'KimiBot',
        'MistralAI-Training',
        'NavuBot',
        'QualifiedBot',
        'SemrushBot-SWA',
        'WARDBot',
        'anthropic-ai',
        'atlassian-bot',
        'cohere-ai',
        'magpie-crawler',
        'meta-externalagent',
        'omgili',
      ].sort(),
    );
  });

  test('robots.txt allows Google-Extended and never names Baiduspider or PetalBot', () => {
    const groups = robotsGroups().filter((group) => group.agents.includes('Google-Extended'));
    expect(groups).toEqual([{ agents: ['Google-Extended'], rules: ['Allow: /'] }]);
    expect(publicFile('robots.txt')).not.toMatch(/Baiduspider|PetalBot/i);
  });

  test('robots.txt has one group for everyone, with the content signals', () => {
    const everyone = robotsGroups().filter((group) => group.agents.includes('*'));
    expect(everyone).toEqual([{ agents: ['*'], rules: ['Allow: /'] }]);
    expect(publicFile('robots.txt')).toContain(
      'User-agent: *\nContent-Signal: search=yes,ai-train=no,use=reference\nAllow: /\n',
    );
  });

  test('robots.txt names the sitemap and llms.txt links only pages that exist', () => {
    expect(publicFile('robots.txt')).toContain('Sitemap: https://peable.to/sitemap.xml');
    const llms = publicFile('llms.txt');
    expect(llms).toStartWith('# Peable\n\n> ');
    for (const [, url] of llms.matchAll(/\]\((https:\/\/peable\.to[^)]*)\)/g)) {
      expect(resolvePage(new URL(url ?? '').pathname)).not.toBeNull();
    }
  });

  test('a file the asset server has, and any .well-known answer, pass through', async () => {
    for (const [path, response] of [
      ['/robots.txt', new Response('x', { headers: { 'Content-Type': 'text/plain' } })],
      ['/.well-known/assetlinks.json', shell()],
      ['/index.html', new Response(null, { status: 308, headers: { Location: '/' } })],
    ] as const) {
      const request = new Request(`https://peable.to${path}`);
      expect(await worker.fetch(request, assets(response))).toBe(response);
    }
  });
});

describe('cache policy', () => {
  const HASHED = 'https://peable.to/_expo/static/js/web/entry-0123456789abcdef0123456789abcdef.js';

  test('a hashed asset is immutable for a year, body and type intact', async () => {
    const result = await worker.fetch(
      new Request(HASHED),
      assets(
        new Response('js', {
          headers: {
            'Content-Type': 'application/javascript',
            'Cache-Control': 'public, max-age=0, must-revalidate',
            ETag: '"abc"',
          },
        }),
      ),
    );
    expect(result.status).toBe(200);
    expect(result.headers.get('Cache-Control')).toBe('public, max-age=31536000, immutable');
    expect(result.headers.get('Content-Type')).toBe('application/javascript');
    expect(result.headers.get('ETag')).toBe('"abc"');
    expect(await result.text()).toBe('js');
  });

  test('a hashed-asset miss is an uncached 404, never the SPA shell', async () => {
    const result = await worker.fetch(new Request(HASHED), assets(shell()));
    expect(result.status).toBe(404);
    expect(result.headers.get('Cache-Control')).toBe('no-store');
    expect(result.headers.get('Content-Type')).toBe('text/plain');
  });
});
