/**
 * The dedicated receive wallet: see what was tipped and send it, with the recovery phrase and every signature
 * staying on this device (Peable ADR 0002, amended 2027-01-02).
 *
 * An Oxy account with no identity key can have a wallet its owner's device made (Mention's creator tips). Enter its
 * recovery phrase here: the phrase makes the wallet's receive key in memory, the account's own addresses come from
 * the gateway and are re-derived locally, balances come from the Explorer, and a send is signed here and relayed
 * by the Explorer. The phrase is never stored, sent or logged, and the key is wiped when this screen closes. It
 * works after the account later gets an Oxy identity key too: the addresses were handed out under this key.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { View, Text, TextInput, ScrollView } from 'react-native';
import { SafeAreaView } from '../src/ui/safe-area-view';
import { useRouter } from 'expo-router';
import { broadcastTransaction, fetchAddressInfo, fetchFeePerByte } from '@peable.to/pay';
import { Button, ScreenHeader } from '../src/ui/components';
import { toast } from '@oxy.so/bloom/toast';
import { useTheme } from '@oxy.so/bloom/theme';
import { useWalletStore } from '../src/wallet/wallet-store';
import { listSocialReceiveAddresses } from '../src/services/gateway-client';
import { formatFairAmount, t } from '../src/i18n';
import { parseFairBaseUnits } from '../src/receive-key-wallet/amount';
import { receiveKeyFromPhrase, type ReceiveKey } from '../src/receive-key-wallet/derive';
import {
  loadReceiveWallet,
  quoteReceiveWalletSend,
  sendFromReceiveWallet,
  type ReceiveWalletChain,
  type ReceiveWalletView,
} from '../src/receive-key-wallet/spend';

const SECTION_LABEL = 'text-muted-foreground text-xs font-semibold uppercase tracking-wider';

const chain: ReceiveWalletChain = {
  listAddresses: (network, after) => listSocialReceiveAddresses(network, after),
  fetchAddressInfo,
  fetchFeePerByte,
  broadcastTransaction,
};

export default function ReceiveWalletScreen() {
  const router = useRouter();
  const network = useWalletStore((s) => s.network);
  const theme = useTheme();
  const key = useRef<ReceiveKey | null>(null);
  const [phrase, setPhrase] = useState('');
  const [view, setView] = useState<ReceiveWalletView | null>(null);
  const [busy, setBusy] = useState(false);
  const [to, setTo] = useState('');
  const [amount, setAmount] = useState('');
  const [sentTxid, setSentTxid] = useState<string | null>(null);

  // The receive key lives only in memory, and only while this screen is open.
  useEffect(
    () => () => {
      key.current?.privateKey.fill(0);
      key.current = null;
    },
    [],
  );

  const open = useCallback(async () => {
    const made = receiveKeyFromPhrase(phrase);
    if (!made) {
      toast.error(t('receiveWallet.invalidPhrase'));
      return;
    }
    setBusy(true);
    try {
      const loaded = await loadReceiveWallet(made, network, chain);
      key.current?.privateKey.fill(0);
      key.current = made;
      setPhrase('');
      setView(loaded);
    } catch {
      made.privateKey.fill(0);
      toast.error(t('receiveWallet.loadFailed'));
    } finally {
      setBusy(false);
    }
  }, [phrase, network]);

  const amountSat = parseFairBaseUnits(amount);
  const quote = view && amountSat ? quoteReceiveWalletSend(view, amountSat, 10) : null;

  const send = useCallback(async () => {
    if (!view || !key.current || !amountSat) return;
    setBusy(true);
    try {
      const { txid } = await sendFromReceiveWallet(
        { key: key.current, view, to: to.trim(), amountSat },
        chain,
      );
      setSentTxid(txid);
      setTo('');
      setAmount('');
      setView(await loadReceiveWallet(key.current, network, chain));
    } catch (error) {
      toast.error(error instanceof Error ? error.message : t('receiveWallet.sendFailed'));
    } finally {
      setBusy(false);
    }
  }, [view, amountSat, to, network]);

  return (
    <SafeAreaView className="flex-1 bg-background">
      <ScreenHeader title={t('receiveWallet.title')} onBack={() => router.back()} />
      <ScrollView contentContainerClassName="gap-4 p-4">
        <Text className="text-muted-foreground">{t('receiveWallet.description')}</Text>

        {!view ? (
          <>
            <Text className={SECTION_LABEL}>{t('receiveWallet.phraseLabel')}</Text>
            <TextInput
              value={phrase}
              onChangeText={setPhrase}
              placeholder={t('receiveWallet.phrasePlaceholder')}
              placeholderTextColor={theme.colors.textSecondary}
              autoCapitalize="none"
              autoCorrect={false}
              autoComplete="off"
              spellCheck={false}
              multiline
              className="min-h-24 rounded-xl border border-border p-3 text-foreground"
              accessibilityLabel={t('receiveWallet.phraseLabel')}
            />
            <Button
              title={t('receiveWallet.open')}
              onPress={() => void open()}
              disabled={busy || phrase.trim().length === 0}
              loading={busy}
            />
          </>
        ) : (
          <>
            <Text className={SECTION_LABEL}>{t('receiveWallet.balance')}</Text>
            <Text className="text-3xl font-semibold text-foreground">
              {formatFairAmount(view.spendableSat)} FAIR
            </Text>
            {view.pendingSat > 0n ? (
              <Text className="text-muted-foreground">
                {t('receiveWallet.pending', { amount: formatFairAmount(view.pendingSat) })}
              </Text>
            ) : null}

            <Text className={SECTION_LABEL}>{t('receiveWallet.received')}</Text>
            {view.paidAddresses.length === 0 ? (
              <Text className="text-muted-foreground">{t('receiveWallet.nothingYet')}</Text>
            ) : (
              view.paidAddresses.map((paid) => (
                <View key={paid.address} className="rounded-xl border border-border p-3">
                  <Text selectable className="text-foreground">
                    {paid.address}
                  </Text>
                  <Text className="text-muted-foreground">
                    {t('receiveWallet.transactions', { count: paid.txCount })}
                  </Text>
                </View>
              ))
            )}

            <Text className={SECTION_LABEL}>{t('receiveWallet.send')}</Text>
            <TextInput
              value={to}
              onChangeText={setTo}
              placeholder={t('receiveWallet.toPlaceholder')}
              placeholderTextColor={theme.colors.textSecondary}
              autoCapitalize="none"
              autoCorrect={false}
              className="rounded-xl border border-border p-3 text-foreground"
              accessibilityLabel={t('receiveWallet.toLabel')}
            />
            <TextInput
              value={amount}
              onChangeText={setAmount}
              placeholder={t('receiveWallet.amountPlaceholder')}
              placeholderTextColor={theme.colors.textSecondary}
              keyboardType="decimal-pad"
              className="rounded-xl border border-border p-3 text-foreground"
              accessibilityLabel={t('receiveWallet.amountLabel')}
            />
            {amountSat && !quote ? (
              <Text className="text-destructive">{t('receiveWallet.insufficient')}</Text>
            ) : null}
            {quote ? (
              <Text className="text-muted-foreground">
                {t('receiveWallet.fee', { amount: formatFairAmount(quote.feeSat) })}
              </Text>
            ) : null}
            <Button
              title={t('receiveWallet.sendAction')}
              onPress={() => void send()}
              disabled={busy || !quote || to.trim() === ''}
              loading={busy}
            />
            {sentTxid ? (
              <Text selectable className="text-muted-foreground">
                {t('receiveWallet.sent', { txid: sentTxid })}
              </Text>
            ) : null}
            <Text className="text-muted-foreground">{t('receiveWallet.onDevice')}</Text>
          </>
        )}
      </ScrollView>
    </SafeAreaView>
  );
}
