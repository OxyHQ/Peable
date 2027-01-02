/**
 * The Tip wallet screen must be REACHABLE by the accounts that need it, not merely exist: creators who sign in by
 * email have no identity wallet, so they arrive on the web (a read-only host) or, on a phone, on the "Set up your
 * Oxy ID" screen. Each entry is checked in the source, with the TypeScript parser, so moving one back under a
 * `readOnly ? null : (...)` branch (as it once was) fails here.
 */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';

const root = join(import.meta.dir, '..', '..');
const parse = (relative: string) => {
  const text = readFileSync(join(root, relative), 'utf8');
  return {
    text,
    file: ts.createSourceFile(relative, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX),
  };
};

function find(node: ts.Node, match: (n: ts.Node) => boolean, out: ts.Node[] = []): ts.Node[] {
  if (match(node)) out.push(node);
  node.forEachChild((child) => {
    find(child, match, out);
  });
  return out;
}

/** Whether any ancestor of `node` is a conditional (or `&&`) whose condition mentions `readOnly`. */
function hiddenWhenReadOnly(node: ts.Node): boolean {
  for (let at: ts.Node | undefined = node.parent; at; at = at.parent) {
    if (ts.isConditionalExpression(at) && at.condition.getText().includes('readOnly')) return true;
    if (ts.isBinaryExpression(at) && at.left.getText().includes('readOnly')) return true;
  }
  return false;
}

describe('the Tip wallet is reachable', () => {
  test('Settings lists it on EVERY host, read-only ones (the web) included, and it opens the screen', () => {
    const { file } = parse('app/(tabs)/settings.tsx');
    const items = find(
      file,
      (n) =>
        ts.isJsxSelfClosingElement(n) &&
        n.tagName.getText() === 'SettingsListItem' &&
        n.attributes.getText().includes('settings.receiveWallet'),
    );
    expect(items).toHaveLength(1);
    expect(hiddenWhenReadOnly(items[0] as ts.Node)).toBe(false);
    const handlers = find(
      file,
      (n) => ts.isVariableDeclaration(n) && n.name.getText() === 'handleReceiveWallet',
    );
    expect(handlers[0]?.getText()).toContain("router.push('/receive-wallet')");
  });

  test('a phone account with no Oxy ID reaches it from the only screen it gets', () => {
    const { text } = parse('src/ui/components/CreateOxyIdView.tsx');
    expect(text).toContain("router.push('/receive-wallet')");
    expect(text).toContain("t('onboarding.tipWallet')");
  });

  test('the route exists in the stack and nothing in the root layout redirects it away', () => {
    const { text, file } = parse('app/_layout.tsx');
    expect(text).toMatch(/name="receive-wallet"/);
    expect(
      find(file, (n) => ts.isJsxOpeningLikeElement(n) && n.tagName.getText() === 'Redirect'),
    ).toHaveLength(0);
  });

  test('the screen asks for no wallet, no PIN and no identity key', () => {
    const { text } = parse('app/receive-wallet.tsx');
    for (const forbidden of [
      'useWalletCapability',
      'hasIdentityKeystore',
      'verifyPin',
      'IdentityKeyManager',
    ]) {
      expect(text).not.toContain(forbidden);
    }
    // It works on any host: web and native alike read the same gateway and Explorer over HTTP.
    expect(text).toContain('listSocialReceiveAddresses');
  });

  test('both languages the app ships name the entries', () => {
    const { text } = parse('src/i18n/index.ts');
    expect((text.match(/'settings\.receiveWallet'/g) ?? []).length).toBe(2);
    expect((text.match(/'onboarding\.tipWallet'/g) ?? []).length).toBe(2);
  });
});
