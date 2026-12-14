/**
 * The web's signed-out screen, which is peable.to's homepage: the sign-in
 * prompt, and below the fold what Peable is and who makes it.
 *
 * The words are `src/i18n/landing-copy.ts`, the same the Worker writes into the
 * HTML before the app mounts (`worker/landing.ts`). Without them here the app
 * would take them off the page as it mounted — for people, and for a crawler
 * that runs JavaScript.
 *
 * The native screen is `SignInView.tsx`.
 */

import { ScrollView, useWindowDimensions, View } from 'react-native';
import { Link, type Href } from 'expo-router';
import { H2, Text } from '@oxy.so/bloom/typography';
import { SignInPrompt } from './SignInPrompt';
import { landingCopy, type LandingLink, type LandingParagraph } from '../../i18n/landing-copy';
import { useLanguageStore } from '../../i18n/store';

function ExternalLink({ text, href }: LandingLink) {
  return (
    <Link href={href as Href} className="underline">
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

export function SignInView() {
  const { height } = useWindowDimensions();
  const language = useLanguageStore((s) => s.language);
  const { sections, footer } = landingCopy(language);

  return (
    <ScrollView className="flex-1 bg-background">
      <View className="items-center justify-center px-8" style={{ minHeight: height }}>
        <SignInPrompt />
      </View>
      <View className="w-full max-w-[640px] self-center px-8 pb-6">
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
