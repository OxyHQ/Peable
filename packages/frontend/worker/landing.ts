/**
 * What `/` shows until the app mounts: React's first commit replaces the root
 * element's children.
 *
 * The first screenful copies the signed-out welcome screen in the app's default
 * (dark) theme — the space under the text is where its button lands — so the app
 * arriving reads as the page finishing, not as a flash. What Peable is sits below
 * that fold, and the mounted web app shows the same words there.
 *
 * The words are `src/i18n/landing-copy.ts`.
 */

import { LANDING_COPY, type LandingParagraph } from '../src/i18n/landing-copy';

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
    #landing header { box-sizing: border-box; min-height: 100%; display: flex; flex-direction: column; align-items: center; justify-content: center; padding: 0 32px; text-align: center; }
    #landing h1 { margin: 0 0 12px; font-size: 24px; line-height: 32px; font-weight: 400; }
    #landing header p { margin: 0 0 76px; }
    #landing p { font-size: 16px; line-height: 24px; color: #a9caed; }
    #landing section, #landing footer { max-width: 640px; margin: 0 auto; padding: 0 32px 24px; }
    #landing h2 { margin: 0; font-size: 18px; line-height: 28px; font-weight: 600; }
    #landing footer { text-align: center; font-size: 16px; color: #a9caed; }
    #landing a { color: inherit; }
  </style>
  <header>
    <h1>${escapeHtml(LANDING_COPY.title)}</h1>
    <p>${escapeHtml(LANDING_COPY.subtitle)}</p>
  </header>${SECTIONS}${FOOTER}
</div>`;
