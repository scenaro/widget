// @vitest-environment jsdom
import { expect, test, vi } from 'vitest';
import { storefrontLocale } from './storefront';
test('uses active shop locale, not browser, without affecting other stores', () => {
  document.documentElement.lang = 'de';
  expect(storefrontLocale()).toBeUndefined();
  vi.stubGlobal('Shopify', {shop: 'example.myshopify.com',locale:'pt-BR'});
  expect(storefrontLocale()).toBe('pt-BR');
  vi.stubGlobal('Shopify', {shop: 'example.myshopify.com',locale:'?bad'});
  expect(storefrontLocale()).toBe('de');
  vi.unstubAllGlobals();
});
