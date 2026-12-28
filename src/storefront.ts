export type StorefrontKind = 'shopify' | 'magento';

/** Which storefront page the widget is running on. Shopify wins when both signals exist. */
export function detectStorefront(): StorefrontKind | null {
  if (typeof window === 'undefined') return null;
  const shopify = (window as Window & { Shopify?: { shop?: string; theme?: unknown } }).Shopify;
  if (shopify && (shopify.shop || shopify.theme)) return 'shopify';
  if ((window as Window & { requirejs?: unknown }).requirejs) return 'magento';
  return null;
}

// Prefer the active storefront language over the browser's fallback language.
export function storefrontLocale(): string | undefined {
  if (detectStorefront() !== 'shopify') return undefined;
  const shop = (window as Window & { Shopify?: { locale?: string } }).Shopify;
  for (const tag of [shop?.locale, document.documentElement.lang]) {
    if (tag && /^[a-z]{2,3}(-[a-z0-9]{2,8})*$/i.test(tag)) return tag;
  }
  return undefined;
}
