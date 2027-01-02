/**
 * The web's signed-out screen, which is peable.to's homepage: a top bar, the
 * sign-in prompt, and below it what Peable is and who makes it.
 *
 * The first screen is shorter than the window on purpose: it ends where the FAQ
 * begins to show, and a cue under the button names it, so a visitor sees at once
 * that there is more to read.
 *
 * The words are `src/i18n/landing-copy.ts`, the same the Worker writes into the
 * HTML before the app mounts (`worker/landing.ts`). Without them here the app
 * would take them off the page as it mounted — for people, and for a crawler
 * that runs JavaScript.
 *
 * The native screen is `SignInView.tsx`.
 */

import { useCallback, useRef } from 'react';
import {
  Pressable,
  ScrollView,
  useWindowDimensions,
  View,
  type ScrollViewInstance,
} from 'react-native';
import { Link, type Href } from 'expo-router';
import { useAuth } from '@oxy.so/services/ui/client';
import { H2, Text } from '@oxy.so/bloom/typography';
import MaterialCommunityIcons from '@expo/vector-icons/MaterialCommunityIcons';
import { Button } from './Button';
import { SignInPrompt } from './SignInPrompt';
import {
  FAQ_ANCHOR,
  landingCopy,
  type LandingLink,
  type LandingNav,
  type LandingParagraph,
} from '../../i18n/landing-copy';
import { useLanguageStore } from '../../i18n/store';

const NAV_HEIGHT = 56;
/** How much of the FAQ the first screen shows under the fold. */
const FAQ_PEEK = 120;
/** The first screen is never cramped on a short window nor an empty field on a tall one. */
const HERO_MIN_HEIGHT = 420;
const HERO_MAX_HEIGHT = 720;
/** Under this width the bar drops "For businesses": Docs, FAQ and Sign in are what fit. */
const COMPACT_WIDTH = 520;

function ExternalLink({
  text,
  href,
  className = 'underline',
}: LandingLink & { className?: string }) {
  return (
    <Link href={href as Href} className={className}>
      {text}
    </Link>
  );
}

/** A paragraph's words, which no two paragraphs of a section share. */
function textOf(parts: LandingParagraph): string {
  return parts.map((part) => (typeof part === 'string' ? part : part.text)).join('');
}

function Paragraph({ parts }: { parts: LandingParagraph }) {
  return (
    <Text className="text-muted-foreground text-base mt-4">
      {parts.map((part) =>
        typeof part === 'string' ? part : <ExternalLink key={part.href} {...part} />,
      )}
    </Text>
  );
}

function TopBar({ nav, onFaq }: { nav: LandingNav; onFaq: () => void }) {
  const { signIn } = useAuth();
  const { width } = useWindowDimensions();
  const compact = width < COMPACT_WIDTH;
  return (
    <View role="navigation" className="w-full bg-background border-b border-border">
      <View
        className="w-full max-w-[1120px] self-center flex-row items-center justify-between px-4"
        style={{ height: NAV_HEIGHT }}
      >
        <Text className="text-foreground text-lg font-semibold">{nav.brand}</Text>
        <View className="flex-row items-center" style={{ gap: compact ? 16 : 24 }}>
          <Text className="text-muted-foreground text-sm">
            <ExternalLink {...nav.docs} className="no-underline" />
          </Text>
          <Pressable role="link" onPress={onFaq}>
            <Text className="text-muted-foreground text-sm">{nav.faq}</Text>
          </Pressable>
          {compact ? null : (
            <Text className="text-muted-foreground text-sm">
              <ExternalLink {...nav.business} className="no-underline" />
            </Text>
          )}
          <Button
            title={nav.signIn}
            onPress={() => void signIn()}
            variant="primary"
            size="sm"
            fullWidth={false}
          />
        </View>
      </View>
    </View>
  );
}

export function SignInView() {
  const { height } = useWindowDimensions();
  const language = useLanguageStore((s) => s.language);
  const { nav, sections, footer } = landingCopy(language);
  const scroller = useRef<ScrollViewInstance>(null);
  const faqTop = useRef(0);
  const heroHeight = Math.min(
    Math.max(height - NAV_HEIGHT - FAQ_PEEK, HERO_MIN_HEIGHT),
    HERO_MAX_HEIGHT,
  );

  // The bar is sticky, so the FAQ stops right under it.
  const scrollToFaq = useCallback(() => {
    scroller.current?.scrollTo({ y: Math.max(faqTop.current - NAV_HEIGHT, 0), animated: true });
  }, []);

  return (
    <ScrollView ref={scroller} className="flex-1 bg-background" stickyHeaderIndices={[0]}>
      <TopBar nav={nav} onFaq={scrollToFaq} />
      <View className="items-center px-6" style={{ height: heroHeight }}>
        <View className="flex-1 w-full items-center justify-center">
          <SignInPrompt />
        </View>
        <Pressable
          role="link"
          onPress={scrollToFaq}
          className="items-center pb-6 pt-2 active:opacity-70"
        >
          <Text className="text-muted-foreground text-sm">{nav.learnMore}</Text>
          <MaterialCommunityIcons name="chevron-down" size={24} color="#a9caed" />
        </Pressable>
      </View>
      <View
        id={FAQ_ANCHOR}
        onLayout={(event) => {
          faqTop.current = event.nativeEvent.layout.y;
        }}
        className="w-full max-w-[640px] self-center px-8 pb-6 pt-8"
      >
        {sections.map(({ question, paragraphs }) => (
          <View key={question} className="pb-6">
            <H2 className="text-foreground text-lg font-semibold">{question}</H2>
            {paragraphs.map((parts) => (
              <Paragraph key={textOf(parts)} parts={parts} />
            ))}
          </View>
        ))}
        <View role="contentinfo" className="items-center">
          <Paragraph parts={footer.madeBy} />
          <View className="flex-row flex-wrap justify-center gap-4 mt-4">
            {footer.links.map((item) => (
              <Text key={item.href} className="text-muted-foreground text-base">
                <ExternalLink {...item} />
              </Text>
            ))}
          </View>
        </View>
      </View>
    </ScrollView>
  );
}
