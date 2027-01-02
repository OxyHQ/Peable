/**
 * What `/` shows until the app mounts: React's first commit replaces the root
 * element's children.
 *
 * The first screenful copies the signed-out welcome screen in the app's default
 * (dark) theme — the top bar, and the space under the text where its button
 * lands — so the app arriving reads as the page finishing, not as a flash. What
 * Peable is sits below, and the mounted web app shows the same words there.
 * "Sign in" is the app's alone: signing in needs it to have mounted.
 *
 * The words are `src/i18n/landing-copy.ts`.
 */

import { FAQ_ANCHOR, LANDING_COPY, type LandingParagraph } from '../src/i18n/landing-copy';

export function escapeHtml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
}

function link({ text, href }: { text: string; href: string }): string {
  return `<a href="${escapeHtml(href)}">${escapeHtml(text)}</a>`;
}

function paragraph(parts: LandingParagraph): string {
  const html = parts.map((part) => (typeof part === 'string' ? escapeHtml(part) : link(part)));
  return `<p>${html.join('')}</p>`;
}

const SECTIONS = LANDING_COPY.sections
  .map(
    ({ question, paragraphs }) => `
  <section>
    <h2>${escapeHtml(question)}</h2>
    ${paragraphs.map(paragraph).join('\n    ')}
  </section>`,
  )
  .join('');

const { nav } = LANDING_COPY;

const NAV = `
  <nav class="bar">
    <span class="brand">${escapeHtml(nav.brand)}</span>
    <span class="links">
      ${link(nav.docs)}
      <a href="#${FAQ_ANCHOR}">${escapeHtml(nav.faq)}</a>
      <span class="wide">${link(nav.business)}</span>
    </span>
  </nav>`;

const FOOTER = `
  <footer>
    ${paragraph(LANDING_COPY.footer.madeBy)}
    <nav>${LANDING_COPY.footer.links.map(link).join(' · ')}</nav>
  </footer>`;

// The shell's `body` does not scroll, so `#landing` does.
export const LANDING_BODY = `
<div id="landing">
  <style>
    #landing { flex: 1; min-width: 0; overflow-y: auto; background: #000f1e; color: #e3efff; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; }
    #landing { scroll-behavior: smooth; }
    #landing .bar { position: sticky; top: 0; z-index: 1; box-sizing: border-box; height: 56px; display: flex; align-items: center; justify-content: space-between; padding: 0 16px; background: #000f1e; border-bottom: 1px solid #16324f; }
    #landing .brand { font-size: 18px; font-weight: 600; }
    #landing .links { display: flex; align-items: center; gap: 24px; font-size: 14px; }
    #landing .links a { color: #a9caed; text-decoration: none; }
    @media (max-width: 519px) { #landing .links { gap: 16px; } #landing .wide { display: none; } }
    #landing header { box-sizing: border-box; height: clamp(420px, calc(100vh - 176px), 720px); display: flex; flex-direction: column; align-items: center; padding: 0 24px 24px; text-align: center; }
    #landing header .intro { flex: 1; display: flex; flex-direction: column; align-items: center; justify-content: center; }
    #landing header .more { font-size: 14px; color: #a9caed; text-decoration: none; }
    #landing #${FAQ_ANCHOR} { scroll-margin-top: 56px; padding-top: 32px; }
    #landing h1 { margin: 0 0 12px; font-size: 30px; line-height: 36px; font-weight: 400; }
    #landing header p { margin: 0 0 76px; }
    #landing p { font-size: 16px; line-height: 24px; color: #a9caed; }
    #landing section, #landing footer { max-width: 640px; margin: 0 auto; padding: 0 32px 24px; }
    #landing h2 { margin: 0; font-size: 18px; line-height: 28px; font-weight: 600; }
    #landing footer { text-align: center; font-size: 16px; color: #a9caed; }
    #landing a { color: inherit; }
  </style>
  ${NAV}
  <header>
    <div class="intro">
      <h1>${escapeHtml(LANDING_COPY.title)}</h1>
      <p>${escapeHtml(LANDING_COPY.subtitle)}</p>
    </div>
    <a class="more" href="#${FAQ_ANCHOR}">${escapeHtml(nav.learnMore)} ↓</a>
  </header>
  <div id="${FAQ_ANCHOR}">${SECTIONS}
  </div>${FOOTER}
</div>`;
