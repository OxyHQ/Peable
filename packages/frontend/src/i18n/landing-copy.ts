/**
 * What peable.to says to a signed-out visitor, in one place: the Worker puts the
 * English copy in the HTML of `/` before the app mounts (`worker/landing.ts`),
 * and the web build renders the same words when it has mounted
 * (`ui/components/SignInView.web.tsx`).
 *
 * Every sentence restates the README, `public/llms.txt`, an app string or an
 * agent rule: change it there first, and give `/` a new `<lastmod>` in
 * `public/sitemap.xml`.
 */

import { OXY_CONSUMER_HEALTH_PRIVACY_URL } from '@peable.to/contracts/vocabulary/legal';

export interface LandingLink {
  readonly text: string;
  readonly href: string;
}

/** A run of text, or a link inside it. */
export type LandingParagraph = readonly (string | LandingLink)[];

export interface LandingSection {
  readonly question: string;
  /** One fact each. */
  readonly paragraphs: readonly LandingParagraph[];
}

/** The top bar of the signed-out page: every entry points at a page or an anchor that exists. */
export interface LandingNav {
  readonly brand: string;
  readonly docs: LandingLink;
  /** The FAQ below the first screen, at `#faq`. */
  readonly faq: string;
  readonly business: LandingLink;
  readonly signIn: string;
  /** The cue under the sign-in button that says there is more below. */
  readonly learnMore: string;
}

export interface LandingCopy {
  readonly title: string;
  readonly subtitle: string;
  readonly nav: LandingNav;
  readonly sections: readonly LandingSection[];
  readonly footer: {
    readonly madeBy: LandingParagraph;
    readonly links: readonly LandingLink[];
  };
}

const OXY_URL = 'https://oxy.so/';
const MENTION_URL = 'https://mention.org/';
const PRIVACY_URL = 'https://oxy.so/transparency/legal/privacy/';
const TERMS_URL = 'https://oxy.so/transparency/legal/terms/';
const REPOSITORY_URL = 'https://github.com/OxyHQ/Peable';
const RELEASES_URL = `${REPOSITORY_URL}/releases`;
const ORBIT_URL = 'https://orbit.peable.to';
/** The Peable documentation; peable.to/docs redirects here (`worker/index.js`). */
export const DOCS_URL = 'https://oxy.so/developers/docs/peable/';
const OPENAPI_URL = 'https://api.peable.to/openapi.json';

/** The id of the FAQ the top bar and the cue under the button scroll to. */
export const FAQ_ANCHOR = 'faq';

export const LANDING_COPY: LandingCopy = {
  title: 'Peable, the payments app by Oxy',
  subtitle: 'Sign in with your Oxy account — your money is just there.',
  nav: {
    brand: 'Peable',
    docs: { text: 'Docs', href: DOCS_URL },
    faq: 'FAQ',
    business: { text: 'For businesses', href: ORBIT_URL },
    signIn: 'Sign in',
    learnMore: 'Frequently asked questions',
  },
  sections: [
    {
      question: 'What is Peable?',
      paragraphs: [
        [
          'Peable is a payments app by Oxy. You use it to send and receive payments, pay for goods and services, approve checkout requests and view your activity.',
        ],
        [
          'Peable is also a payments platform: a merchant workspace, APIs, SDKs and a hosted checkout that share one payment lifecycle, for fiat and FairCoin payments.',
        ],
        [
          'The app is a FairCoin wallet with your Oxy identity, public profiles, receive codes, contacts and pockets.',
        ],
        ['Every Peable user has a public profile at peable.to/@username.'],
        [
          'Other Oxy apps can open Peable’s payment sheet, so you can pay a person without leaving them.',
        ],
      ],
    },
    {
      question: 'Is Peable self-custodial?',
      paragraphs: [
        [
          'Yes. The FairCoin wallet in Peable is self-custodial: your keys stay on your device, and signing happens there.',
        ],
        [
          'The Peable gateway holds watch-only public keys. It can follow a payment, but it cannot spend your funds.',
        ],
        [
          'Card and other fiat payments are processed by a payment provider. The methods on offer depend on that provider and on what the merchant can accept.',
        ],
      ],
    },
    {
      question: 'Which platforms does Peable run on?',
      paragraphs: [
        ['Peable runs in a web browser at peable.to.'],
        [
          'The hosted checkout at checkout.peable.to runs in the browser of the person who is paying.',
        ],
        [
          'There is also an Android app, published as a pre-release APK on ',
          { text: 'the GitHub releases page', href: RELEASES_URL },
          '.',
        ],
        [
          'In a browser the app is read-only: you can receive and see your payments. To send, open Peable on your phone.',
        ],
      ],
    },
    {
      question: 'How do you sign in to Peable?',
      paragraphs: [
        [
          'You sign in with your Oxy account, the same one you use in other Oxy apps. There is no separate Peable account to create.',
        ],
        [
          'On Android, your wallet comes from your Oxy identity. Commons by Oxy keeps the identity key on your phone, and Peable never holds it.',
        ],
        ['Someone paying at a Peable hosted checkout does not need an Oxy account.'],
      ],
    },
    {
      question: 'Can businesses accept payments with Peable?',
      paragraphs: [
        [
          'Yes. Businesses and platforms accept payments with payment links, hosted checkout, subscriptions and APIs.',
        ],
        [
          'They manage them in ',
          { text: 'Orbit by Peable', href: ORBIT_URL },
          ', the merchant workspace for payments, webhook deliveries, merchant settings, tax and contributions.',
        ],
        ["FairCoin payments go straight to the merchant's own wallet."],
        ['Each FairCoin payment gets its own receive address, so payments are told apart.'],
        ['Customers manage their subscriptions in a customer portal.'],
      ],
    },
    {
      question: 'Can developers add Peable to a website or app?',
      paragraphs: [
        [
          'Yes. The browser SDK gives you an embeddable button, a QR payment window, app handoff and realtime status.',
        ],
        [
          'Merchant credentials stay on your server, and opening or closing a payment window is never proof of payment.',
        ],
        ['Your server learns the result of a payment from signed webhooks.'],
        [
          'Start with the ',
          { text: 'Peable documentation', href: DOCS_URL },
          ' or the ',
          { text: 'OpenAPI description', href: OPENAPI_URL },
          '.',
        ],
      ],
    },
    {
      question: 'Can you buy or sell FairCoin with Peable?',
      paragraphs: [
        [
          'No. Peable accepts FairCoin as a way to pay for goods and services. It does not buy or sell FairCoin and does not offer cryptocurrency exchange or brokerage.',
        ],
      ],
    },
    {
      question: "Where is Peable's source code?",
      paragraphs: [
        [
          'The code of the app, the API and the SDKs is public at ',
          { text: 'github.com/OxyHQ/Peable', href: REPOSITORY_URL },
          '.',
        ],
        ['It is source-available under the Breathe License 1.0.'],
      ],
    },
  ],
  footer: {
    madeBy: ['Peable is made by ', { text: 'Oxy', href: OXY_URL }, '.'],
    links: [
      { text: 'Built by Oxy', href: OXY_URL },
      { text: 'Mention', href: MENTION_URL },
      { text: 'Privacy', href: PRIVACY_URL },
      { text: 'Consumer Health Data Privacy', href: OXY_CONSUMER_HEALTH_PRIVACY_URL },
      { text: 'Terms', href: TERMS_URL },
      { text: 'Source code', href: REPOSITORY_URL },
    ],
  },
};

const LANDING_COPY_ES: LandingCopy = {
  title: 'Peable, la app de pagos de Oxy',
  subtitle: 'Inicia sesión con tu cuenta Oxy — tu dinero ya está ahí.',
  nav: {
    brand: 'Peable',
    docs: { text: 'Docs', href: DOCS_URL },
    faq: 'Preguntas',
    business: { text: 'Para negocios', href: ORBIT_URL },
    signIn: 'Entrar',
    learnMore: 'Preguntas frecuentes',
  },
  sections: [
    {
      question: '¿Qué es Peable?',
      paragraphs: [
        [
          'Peable es una app de pagos de Oxy. Sirve para enviar y recibir pagos, pagar bienes y servicios, aprobar solicitudes de pago y ver tu actividad.',
        ],
        [
          'Peable es también una plataforma de pagos: un espacio de trabajo para comercios, APIs, SDKs y un checkout alojado que comparten un mismo ciclo de pago, para pagos en dinero fiat y en FairCoin.',
        ],
        [
          'La app es un monedero de FairCoin con tu identidad Oxy, perfiles públicos, códigos de cobro, contactos y bolsillos.',
        ],
        ['Cada usuario de Peable tiene un perfil público en peable.to/@usuario.'],
        [
          'Otras apps de Oxy pueden abrir la hoja de pago de Peable, para pagar a una persona sin salir de ellas.',
        ],
      ],
    },
    {
      question: '¿Peable es de autocustodia?',
      paragraphs: [
        [
          'Sí. El monedero de FairCoin de Peable es de autocustodia: tus claves no salen de tu dispositivo y las firmas se hacen en él.',
        ],
        [
          'La pasarela de Peable solo tiene claves públicas de observación. Puede seguir un pago, pero no puede gastar tus fondos.',
        ],
        [
          'Los pagos con tarjeta y otros pagos fiat los procesa un proveedor de pagos. Los métodos disponibles dependen de ese proveedor y de lo que el comercio pueda aceptar.',
        ],
      ],
    },
    {
      question: '¿En qué plataformas funciona Peable?',
      paragraphs: [
        ['Peable funciona en el navegador en peable.to.'],
        ['El checkout alojado en checkout.peable.to funciona en el navegador de quien paga.'],
        [
          'También hay una app para Android, publicada como APK preliminar en ',
          { text: 'la página de versiones de GitHub', href: RELEASES_URL },
          '.',
        ],
        [
          'En el navegador la app es de solo lectura: puedes recibir y ver tus pagos. Para enviar, abre Peable en tu teléfono.',
        ],
      ],
    },
    {
      question: '¿Cómo se inicia sesión en Peable?',
      paragraphs: [
        [
          'Inicias sesión con tu cuenta Oxy, la misma que usas en otras apps de Oxy. No hay que crear una cuenta de Peable aparte.',
        ],
        [
          'En Android, tu monedero sale de tu identidad Oxy. Commons by Oxy guarda la clave de identidad en tu teléfono y Peable nunca la tiene.',
        ],
        ['Quien paga en un checkout alojado de Peable no necesita una cuenta Oxy.'],
      ],
    },
    {
      question: '¿Los negocios pueden cobrar con Peable?',
      paragraphs: [
        [
          'Sí. Los negocios y las plataformas cobran con enlaces de pago, checkout alojado, suscripciones y APIs.',
        ],
        [
          'Los gestionan en ',
          { text: 'Orbit by Peable', href: ORBIT_URL },
          ', el espacio de trabajo del comercio para pagos, entregas de webhooks, ajustes, impuestos y contribuciones.',
        ],
        ['Los pagos en FairCoin van directamente al monedero del propio comercio.'],
        ['Cada pago en FairCoin tiene su propia dirección de cobro, así los pagos se distinguen.'],
        ['Los clientes gestionan sus suscripciones en un portal de cliente.'],
      ],
    },
    {
      question: '¿Los desarrolladores pueden añadir Peable a una web o una app?',
      paragraphs: [
        [
          'Sí. El SDK para navegador ofrece un botón incrustable, una ventana de pago con QR, el paso a la app y el estado en tiempo real.',
        ],
        [
          'Las credenciales del comercio se quedan en tu servidor, y abrir o cerrar una ventana de pago nunca prueba que se haya pagado.',
        ],
        ['Tu servidor conoce el resultado de un pago por webhooks firmados.'],
        [
          'Empieza por la ',
          { text: 'documentación de Peable', href: DOCS_URL },
          ' o la ',
          { text: 'descripción OpenAPI', href: OPENAPI_URL },
          '.',
        ],
      ],
    },
    {
      question: '¿Se puede comprar o vender FairCoin con Peable?',
      paragraphs: [
        [
          'No. Peable acepta FairCoin como forma de pagar bienes y servicios. No compra ni vende FairCoin y no ofrece cambio ni intermediación de criptomonedas.',
        ],
      ],
    },
    {
      question: '¿Dónde está el código fuente de Peable?',
      paragraphs: [
        [
          'El código de la app, la API y los SDKs es público en ',
          { text: 'github.com/OxyHQ/Peable', href: REPOSITORY_URL },
          '.',
        ],
        ['Su código está disponible bajo la licencia Breathe License 1.0.'],
      ],
    },
  ],
  footer: {
    madeBy: ['Peable está hecho por ', { text: 'Oxy', href: OXY_URL }, '.'],
    links: [
      { text: 'Built by Oxy', href: OXY_URL },
      { text: 'Mention', href: MENTION_URL },
      { text: 'Privacidad', href: PRIVACY_URL },
      {
        text: 'Privacidad de datos de salud del consumidor',
        href: OXY_CONSUMER_HEALTH_PRIVACY_URL,
      },
      { text: 'Términos', href: TERMS_URL },
      { text: 'Código fuente', href: REPOSITORY_URL },
    ],
  },
};

/** The copy in the app's language: a language with no table reads English, as `t()` does. */
export function landingCopy(language: string): LandingCopy {
  return language === 'es' ? LANDING_COPY_ES : LANDING_COPY;
}
