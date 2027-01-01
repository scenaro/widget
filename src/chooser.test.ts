import { describe, expect, it, vi, beforeEach } from 'vitest';
// @vitest-environment jsdom
import { textPublication, assistantCopy, buildChooser, buildDockChoices } from './chooser';

describe('assistantCopy', () => {
  beforeEach(() => document.documentElement.removeAttribute('lang'));

  it('uses the French defaults when the script has no labels', () => {
    expect(assistantCopy({}, '')).toEqual({
      name: 'Conseiller',
      role: 'Disponible',
      chatLabel: 'Par écrit',
      immersiveLabel: 'En immersion',
      waiting: 'Le chat écrit arrive bientôt.',
    });
  });

  it.each(['fr', 'fr-CA', 'FR'])('keeps the French defaults on a %s page', (lang) => {
    document.documentElement.lang = lang;
    expect(assistantCopy({}, '').immersiveLabel).toBe('En immersion');
  });

  it.each(['en', 'en-US', 'de'])('uses the English defaults on a %s page', (lang) => {
    document.documentElement.lang = lang;
    expect(assistantCopy({}, '')).toEqual({
      name: 'Adviser',
      role: 'Available',
      chatLabel: 'In writing',
      immersiveLabel: 'Immersive',
      waiting: 'Written chat is coming soon.',
    });
  });

  it('keeps the attributes ahead of the page language', () => {
    document.documentElement.lang = 'en';
    const copy = assistantCopy({ assistantRole: 'Caviste', immersiveLabel: 'Entrer' }, 'Louis');
    expect(copy).toMatchObject({ name: 'Louis', role: 'Caviste', immersiveLabel: 'Entrer' });
  });

  it('prefers the attributes, then the floating label', () => {
    expect(assistantCopy({
      assistantName: ' Louis ',
      assistantRole: 'Assistant caviste',
      chatLabel: 'Écrire',
      immersiveLabel: 'Entrer',
    }, 'Conseiller').name).toBe('Louis');
    expect(assistantCopy({}, '  Louis  ').name).toBe('Louis');
  });
});

// A disabled written-chat entry blocked the Shopify storefront review.
describe('available conversation entry points', () => {
  beforeEach(() => {
    vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: false })));
  });
  it.each(['dock', 'popup', 'sheet'] as const)('offers a working immersive entry in the %s launcher', (variant) => {
    const copy = assistantCopy({}, '');
    const menu = variant === 'dock' ? buildDockChoices(copy) : buildChooser(copy, variant);
    expect(menu.querySelector('[data-scenaro-choice="chat"]')).toBeNull();
    const entry = menu.querySelector<HTMLButtonElement>('[data-scenaro-choice="immersive"]');
    expect(entry).not.toBeNull();
    expect(entry?.disabled).toBe(false);
  });
});

describe('separate written publication', () => {
  const main = 'abcdef01-1111-4111-8111-111111111111';
  it('only accepts a distinct public UUID', () => {
    for (const candidate of [undefined, '', main.toUpperCase(), 'invalid', main + '-']) {
      expect(textPublication(main, candidate)).toBe('');
    }
    expect(textPublication('', main)).toBe('');
    expect(textPublication(main, '  ABCDEF02-1111-4111-8111-111111111111 ')).toBe(main.replace('01-', '02-'));
  });
  it.each(['dock', 'popup', 'sheet'] as const)('shows two enabled choices in %s', (variant) => {
    vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: false })));
    const copy = assistantCopy({ chatLabel: 'Write' }, '');
    const menu = variant === 'dock' ? buildDockChoices(copy, true) : buildChooser(copy, variant, true);
    expect(menu.querySelectorAll('button[data-scenaro-choice]:enabled')).toHaveLength(2);
    expect(menu.querySelector('[data-scenaro-choice="chat"]')?.textContent).toContain('Write');
  });
});
