import { presentExperience, prepareExperience, whenIframeReady } from './experience-transition';
import { assistantCopy, buildChooser, buildDockChoices, buildWaiting, ensureChooserStyles, isWideChooser, motionMs } from './chooser';
import { defaultLabels } from './page-language';
import { launcherMarkSvg } from './cover-loader';
import { AppearanceName, appearanceOf, beginPageTakeover, createLoaderFrame, fadeLoader, IMMERSIVE_LOADER_STATUS, LOADER_FADE_MS, LOADER_HOLD_MS, PageTakeoverSession, pinHostPage, placeFixedBox, playLoader, visibleViewportBox } from './page-takeover';
import { detectStorefront, storefrontLocale } from './storefront';
import { avoidShopifyPreviewBar } from './shopify-preview';
import { isIframeMessage, isWidgetPayload, postToIframe, redirectUrl } from './message-boundary';
import { locateExperience } from './experience-location';
import { installWidgetTelemetry } from './telemetry';
import { CapabilityRequest, CapabilityResponse, CartRequest, ScenaroOpenConfig } from './types';

/** Docked, the panel keeps this share of the window; a click takes the rest. */
const DOCKED_SHARE = 66.667;
const PANEL_SLIDE_MS = 480;

type LaunchShell = 'appearance' | 'takeover' | 'fade' | 'chat';

/** Stored overflow values to restore when exiting fullscreen */
let parentOverflow: { html: string; body: string } | null = null;

/** Wake Lock API (screen awake) - optional on Navigator */
interface WakeLockSentinel extends EventTarget {
  release(): Promise<void>;
}

export class ScenaroWidget {
  private publicationId: string;
  private entries: string[] = [];
  private appearance: AppearanceName = 'takeover';
  private scriptEl: HTMLScriptElement | null = null;
  private iframe: HTMLIFrameElement | null = null;
  private panel: HTMLElement | null = null;
  private overlay: HTMLElement | null = null;
  private takeover: PageTakeoverSession | null = null;
  private sessionId = 0;
  private stampedConversation = '';
  private opening = false;
  private panelMode: 'docked' | 'full' = 'docked';
  private engine: any = null; // Typed as any because it might be loaded dynamically
  private listeners: Map<string, Function[]> = new Map();
  private metadata: Record<string, any> = {};
  /** True when iframe is appended to body (fullscreen), so we hide parent scrollbars */
  private isFullscreenAttachment: boolean = false;
  /** Viewport listeners for fullscreen dynamic height - removed in close() */
  private viewportResizeHandler: (() => void) | null = null;
  /** Puts the store back where it was when the fullscreen iframe closes. */
  private releaseHostPage: (() => void) | null = null;
  private experienceActive = false;
  private wakeLockPending = false;
  private wakeLockSentinel: WakeLockSentinel | null = null;
  private visibilityChangeHandler: (() => void) | null = null;
  private shell: LaunchShell = 'appearance';
  private nextShell: LaunchShell | null = null;
  private chatEmbed = false;
  private nextChat = false;
  private chooser: HTMLElement | null = null;
  private chooserBackdrop: HTMLElement | null = null;
  private fadeVeil: HTMLElement | null = null;
  private floatingButton: HTMLElement | null = null;
  private dock: HTMLElement | null = null;
  private onChooserKey: ((event: KeyboardEvent) => void) | null = null;
  private onChooserOutside: ((event: MouseEvent) => void) | null = null;

  constructor() {
    installWidgetTelemetry();
    this.publicationId = this.detectConfig();
    this.init();
    this.mountLaunchers();
    // Mark as initialized
    (window as any).Scenaro._initialized = true;
  }

  private bindScript(script: HTMLScriptElement): string {
    this.scriptEl = script;
    const raw = script.dataset.entries || '';
    this.entries = raw.split(',').map((entry) => entry.trim()).filter(Boolean);
    this.appearance = appearanceOf(script.dataset.appearance);
    return (script.dataset.publicationId || '').trim();
  }

  private detectConfig(): string {
    // The executing script is the release bundle. Its src directory is where
    // engines and connectors are loaded from. The stable loader tag also
    // carries data-publication-id, so a document-order scan would pick that
    // one and point engines at the CDN root.
    const current = document.currentScript;
    if (current instanceof HTMLScriptElement && current.dataset.publicationId) {
      const publicationId = this.bindScript(current);
      if (publicationId) return publicationId;
    }

    const scripts = document.getElementsByTagName('script');
    let publicationId = '';

    for (let i = 0; i < scripts.length; i++) {
      const script = scripts[i];
      if (script.dataset.publicationId && script.dataset.publicationId !== '') {
        publicationId = this.bindScript(script);
        break;
      }
    }
    if (!publicationId) {
      console.warn('[Scenaro] No data-publication-id found. Please ensure the data-publication-id attribute is set on the script tag.');
    }

    return publicationId;
  }


  private init() {
    // Expose global API
    (window as any).Scenaro = {
      open: this.open.bind(this),
      close: this.close.bind(this),
      on: this.on.bind(this),
      off: this.off.bind(this),
      updateMetadata: this.updateMetadata.bind(this),
    };

    // Listen for messages from Iframe
    window.addEventListener('message', this.handleMessage.bind(this));
    
    // Listen for language changes
    window.addEventListener('languageChanged', () => {
      this.handleLanguageChange();
    });
  }

  public async open(config?: ScenaroOpenConfig) {
    if (this.iframe || this.opening || this.panel || this.fadeVeil) return; // Already open
    this.opening = true;
    this.shell = this.nextShell ?? 'appearance';
    this.nextShell = null;
    this.chatEmbed = this.nextChat;
    this.nextChat = false;

    // Publication ID: config override or script tag
    const publicationId = (config?.publicationId && config.publicationId.trim() !== '')
      ? config.publicationId.trim()
      : this.publicationId;

    // Store metadata if provided
    if (config?.metadata) {
      this.metadata = { ...this.metadata, ...config.metadata };
    }

    // Emit 'open' event
    this.emit('open');

    try {
      await this.createIframe(publicationId);
      if (this.iframe) await this.loadEngine(publicationId);
    } finally {
      this.opening = false;
    }
  }

  public close() {
    this.dismissChooser();
    if (!this.iframe && !this.panel && !this.takeover && !this.fadeVeil && !this.opening) return;
    this.sessionId += 1;

    this.stopViewportListeners();
    this.experienceActive = false;
    this.stopWakeLockVisibilityReacquire();
    this.releaseWakeLock();
    this.setParentScrollbarsHidden(false);
    this.isFullscreenAttachment = false;
    this.panelMode = 'docked';

    const panel = this.panel;
    const overlay = this.overlay;
    const iframe = this.iframe;
    const takeover = this.takeover;
    const fadeVeil = this.fadeVeil;
    this.panel = null;
    this.overlay = null;
    this.iframe = null;
    this.takeover = null;
    this.fadeVeil = null;
    this.emit('close');

    if (takeover) {
      void this.dismissTakeover(takeover, iframe);
      return;
    }

    this.releasePinnedHost();
    this.setLaunchersHidden(false);
    fadeVeil?.remove();

    if (overlay) {
      overlay.style.opacity = '0';
      const removeOverlay = () => overlay.remove();
      overlay.addEventListener('transitionend', removeOverlay, { once: true });
      window.setTimeout(removeOverlay, 520);
    }

    if (panel) {
      panel.style.transform = 'translateX(100%)';
      const remove = () => {
        panel.remove();
      };
      panel.addEventListener('transitionend', remove, { once: true });
      window.setTimeout(remove, 520);
      return;
    }

    iframe?.remove();
  }

  /** Pin the store only once the iframe covers it. The opening sweep must not do this. */
  private holdHostPage(): void {
    if (this.releaseHostPage) return;
    this.releaseHostPage = pinHostPage();
  }

  private releasePinnedHost(): void {
    const release = this.releaseHostPage;
    this.releaseHostPage = null;
    release?.();
  }

  /** Hide or restore scrollbars on the parent document (html + body) when iframe is fullscreen. */
  private setParentScrollbarsHidden(hide: boolean): void {
    const doc = document;
    const html = doc.documentElement;
    const body = doc.body;
    if (hide) {
      parentOverflow = {
        html: html.style.overflow || '',
        body: body.style.overflow || '',
      };
      html.style.overflow = 'hidden';
      body.style.overflow = 'hidden';
    } else if (parentOverflow) {
      html.style.overflow = parentOverflow.html;
      body.style.overflow = parentOverflow.body;
      parentOverflow = null;
    }
  }

  /** Fit the open iframe, and its cover to the visible viewport, including Chrome's URL bar. */
  private applyViewportHeight(): void {
    const box = visibleViewportBox();
    if (this.panel && this.panelMode === 'full') this.panel.style.height = `${box.height}px`;
    if (this.isFullscreenAttachment && this.iframe) placeFixedBox(this.iframe, box);
    if (this.fadeVeil) placeFixedBox(this.fadeVeil, box);
  }

  /** Attach resize/orientation/visualViewport listeners so fullscreen iframe height tracks visible viewport. */
  private startViewportListeners(): void {
    if (!this.isFullscreenAttachment || this.viewportResizeHandler) return;
    const apply = () => this.applyViewportHeight();
    this.viewportResizeHandler = apply;
    window.addEventListener('resize', apply);
    window.addEventListener('orientationchange', apply);
    const vv = (window as Window & { visualViewport?: { addEventListener: (e: string, fn: () => void) => void } }).visualViewport;
    if (vv?.addEventListener) {
      vv.addEventListener('resize', apply);
      vv.addEventListener('scroll', apply);
    }
    this.applyViewportHeight();
  }

  /** Remove viewport listeners. Call on close. */
  private stopViewportListeners(): void {
    if (!this.viewportResizeHandler) return;
    const apply = this.viewportResizeHandler;
    this.viewportResizeHandler = null;
    window.removeEventListener('resize', apply);
    window.removeEventListener('orientationchange', apply);
    const vv = (window as Window & { visualViewport?: { removeEventListener: (e: string, fn: () => void) => void } }).visualViewport;
    if (vv?.removeEventListener) {
      vv.removeEventListener('resize', apply);
      vv.removeEventListener('scroll', apply);
    }
  }

  /** Acquire screen wake lock so device doesn't sleep while iframe is open. No-op if unsupported. */
  private async acquireWakeLock(): Promise<void> {
    const nav = navigator as Navigator & { wakeLock?: { request(type: 'screen'): Promise<WakeLockSentinel> } };
    if (!nav.wakeLock || !this.experienceActive || !this.iframe || this.wakeLockSentinel || this.wakeLockPending || document.visibilityState !== 'visible') return;
    const session = this.sessionId;
    this.wakeLockPending = true;
    try {
      const lock = await nav.wakeLock.request('screen');
      if (!this.experienceActive || session !== this.sessionId || !this.iframe) {
        await lock.release();
        return;
      }
      this.wakeLockSentinel = lock;
      lock.addEventListener('release', () => {
        if (this.wakeLockSentinel === lock) this.wakeLockSentinel = null;
      });
    } catch {
      // Unsupported or denied; fail silently.
    } finally { this.wakeLockPending = false; }
  }

  private async releaseWakeLock(): Promise<void> {
    const lock = this.wakeLockSentinel;
    this.wakeLockSentinel = null;
    try { await lock?.release(); } catch { /* already released */ }
  }

  /** Re-acquire wake lock when tab becomes visible and iframe is still open. */
  private startWakeLockVisibilityReacquire(): void {
    if (this.visibilityChangeHandler) return;
    this.visibilityChangeHandler = () => {
      if (document.visibilityState === 'visible' && this.iframe && this.experienceActive) {
        this.acquireWakeLock();
      }
    };
    document.addEventListener('visibilitychange', this.visibilityChangeHandler);
  }

  /** Remove visibilitychange listener. Call on close. */
  private stopWakeLockVisibilityReacquire(): void {
    if (!this.visibilityChangeHandler) return;
    document.removeEventListener('visibilitychange', this.visibilityChangeHandler);
    this.visibilityChangeHandler = null;
  }

  public on(event: string, callback: Function) {
    if (!this.listeners.has(event)) {
        this.listeners.set(event, []);
    }
    this.listeners.get(event)?.push(callback);
  }

  public off(event: string, callback: Function) {
      if (!this.listeners.has(event)) return;
      
      const callbacks = this.listeners.get(event);
      if (callbacks) {
          const index = callbacks.indexOf(callback);
          if (index !== -1) {
              callbacks.splice(index, 1);
          }
      }
  }

  private emit(event: string, data?: any) {
      const callbacks = this.listeners.get(event);
      if (callbacks) {
          callbacks.forEach(cb => cb(data));
      }
  }

  private detectCMS(): string | null {
    return detectStorefront();
  }

  private adapterLoaded: string | null = null;

  private async loadAdapter(adapterName: string): Promise<void> {
    // Skip if adapter already loaded (prevents React Strict Mode double-mount issues)
    if (this.adapterLoaded === adapterName) {
      return;
    }

    // Set flag immediately to prevent race condition with concurrent calls
    this.adapterLoaded = adapterName;

    if (!this.publicationId) {
      console.warn('[Scenaro] No publication ID available, cannot load adapter');
      return;
    }

    const cdnBaseUrl = this.getCDNBaseUrl();
    const engineName = 'commerce'; // Default to commerce for now

    try {
      // Load connector
      const connectorUrl = `${cdnBaseUrl}/connectors/${adapterName}.js`;
      await import(connectorUrl);
      console.log(`[Scenaro] Loaded connector: ${adapterName}`);

      // Engine already created by loadEngine(); only load connector for this capability
      if (this.engine) {
        return;
      }

      // Load engine (only if not already loaded by loadEngine())
      const engineUrl = `${cdnBaseUrl}/engines/${engineName}.js`;
      const engineModule = await import(engineUrl);
      const EngineClass = engineModule[`${engineName.charAt(0).toUpperCase() + engineName.slice(1)}Engine`];

      if (!EngineClass) {
        console.error(`[Scenaro] Engine class not found: ${engineName}`);
        return;
      }

      this.engine = new EngineClass();

      if (this.iframe) {
        this.engine.setIframe(this.iframe);
      }

      await this.engine.initialize(this.publicationId);
    } catch (error) {
      console.error(`[Scenaro] Failed to load adapter ${adapterName}:`, error);
    }
  }

  private async handleCapabilityRequest(payload: CapabilityRequest): Promise<void> {
    // Resolve adapter: use payload.adapter hint or detect CMS
    const adapter = payload.adapter || this.detectCMS();

    const capabilities: Record<string, boolean> = {};

    // For each requested capability, try to load and mark as available
    for (const capability of payload.capabilities) {
      if (capability === 'cart' && adapter) {
        try {
          await this.loadAdapter(adapter);
          capabilities.cart = true;
        } catch (error) {
          console.warn(`[Scenaro] Failed to load cart capability with adapter ${adapter}:`, error);
          capabilities.cart = false;
        }
      } else {
        capabilities[capability] = false; // Unknown capability or no adapter
      }
    }

    // Send response to iframe
    const response: CapabilityResponse = {
      type: 'SCENARO_CAPABILITY_RESPONSE',
      requestId: payload.requestId,
      capabilities
    };

    if (this.iframe && this.iframe.contentWindow) {
      postToIframe(this.iframe, response);
    }
  }

  private async createIframe(publicationId?: string) {
    const id = publicationId ?? this.publicationId;
    const iframe = document.createElement('iframe');
    iframe.id = 'scenaro-iframe';

    if (!id) {
      console.warn('[Scenaro] No publication ID available, cannot create iframe');
      return;
    }

    // Resolve the real experience before pinning its origin. A redirecting
    // embed URL would otherwise reject legitimate messages from the final host.
    const sessionId = this.sessionId;
    const embedOverride = this.chatEmbed ? '' : this.scriptEl?.dataset.iframeUrl;
    iframe.src = await locateExperience(id, this.scriptEl?.src, embedOverride,
      typeof this.metadata.language === 'string' ? this.metadata.language : storefrontLocale());
    if (sessionId !== this.sessionId) return;
    void whenIframeReady(iframe);
    iframe.allow = "microphone *; autoplay *";
    iframe.style.border = 'none';
    iframe.style.zIndex = '2147483647';
    iframe.style.pointerEvents = 'auto';
    iframe.style.touchAction = 'manipulation';

    // Prefer #scenaro-container so iframe is in-page (not fullscreen). Wait for it if not yet in DOM.
    // The floating chooser picks its own shell and does not fall into that container.
    const container = this.shell === 'appearance' ? await this.getContainerOrWait() : null;
    if (sessionId !== this.sessionId) {
      iframe.remove();
      return;
    }
    if (container) {
      Object.assign(iframe.style, { width: '100%', height: '100%', display: 'block' });
      container.appendChild(iframe);
      this.iframe = iframe;
    } else if (this.shell === 'chat') {
      this.mountChatPanel(iframe);
      this.iframe = iframe;
    } else if (this.shell === 'fade') {
      await this.mountFade(iframe, sessionId);
    } else if (this.shell === 'takeover' || this.appearance !== 'panel') {
      await this.mountTakeover(iframe, sessionId);
    } else {
      this.iframe = iframe;
      this.mountDockedPanel(iframe);
      void this.presentDockedPanel(iframe);
    }

    if (sessionId !== this.sessionId) return;
    // The mounted welcome/chooser must not keep the host page awake.
  }

  /** Wait briefly for #scenaro-container (e.g. React mount) so iframe can be in-page, not fullscreen. */
  private getContainerOrWait(): Promise<HTMLElement | null> {
    const id = 'scenaro-container';
    const existing = document.getElementById(id);
    if (existing) return Promise.resolve(existing);

    const maxWait = 800;
    const interval = 50;
    return new Promise((resolve) => {
      const deadline = Date.now() + maxWait;
      const check = () => {
        const el = document.getElementById(id);
        if (el) {
          resolve(el);
          return;
        }
        if (Date.now() >= deadline) {
          resolve(null);
          return;
        }
        setTimeout(check, interval);
      };
      setTimeout(check, interval);
    });
  }

  private async loadEngine(publicationId?: string) {
      const id = publicationId ?? this.publicationId;
      if (!id) {
          console.warn('[Scenaro] No publication ID available, cannot load engine');
          return;
      }

      // Default to 'commerce' engine
      const engineName = 'commerce';
      
      try {
          // Determine CDN base URL from current script location or use default
          const cdnBaseUrl = this.getCDNBaseUrl();
          
          // Load engine from CDN using absolute URL
          const engineUrl = `${cdnBaseUrl}/engines/${engineName}.js`;
          const engineModule = await import(engineUrl);
          const EngineClass = engineModule[`${engineName.charAt(0).toUpperCase() + engineName.slice(1)}Engine`];
          
          if (!EngineClass) {
              console.error(`[Scenaro] Engine class not found: ${engineName}`);
              return;
          }
          
          this.engine = new EngineClass();
          
          if (this.iframe) {
              this.engine.setIframe(this.iframe);
          }
          
          await this.engine.initialize(id);
      } catch (error) {
          console.error(`[Scenaro] Failed to load engine ${engineName}:`, error);
      }
  }

  private getCDNBaseUrl(): string {
      const src = this.scriptEl?.src;
      if (src) {
        try {
          const url = new URL(src);
          return url.origin + url.pathname.replace(/\/[^/]*$/, '');
        } catch {
          return 'https://cdn.scenaro.io';
        }
      }
      return 'https://cdn.scenaro.io';
  }

  /** Entries (floating, product, search) come from data-entries on the script tag. */
  private mountLaunchers() {
    const start = () => {
      if (!this.entries.length || !this.publicationId) return;
      if (this.entries.includes('floating')) this.mountFloatingLauncher();
      if (this.entries.includes('product')) this.mountProductLauncher();
      if (this.entries.includes('search')) this.mountSearchLauncher();
    };
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', start, { once: true });
    } else {
      start();
    }
  }

  private mountFloatingLauncher() {
    const button = this.launcherRoot('floating', this.launcherLabel('floating', defaultLabels().adviser));
    this.floatingButton = button;
    button.setAttribute('aria-expanded', 'false');
    button.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      if (this.chooser || this.dock?.classList.contains('is-open')) {
        this.dismissChooser();
        return;
      }
      if (this.iframe || this.panel || this.takeover || this.fadeVeil) {
        this.close();
        return;
      }
      this.mountChooser();
    });

    if (button.classList.contains('scenaro-glass-launcher')) {
      const shell = document.createElement('div');
      shell.className = 'scenaro-dock';
      shell.dataset.scenaroChrome = '1';
      if (this.buttonTone() === 'black') shell.classList.add('is-black');
      shell.append(button, buildDockChoices(this.copy()));
      shell.addEventListener('click', (event) => {
        const target = event.target as HTMLElement | null;
        const choiceEl = target?.closest<HTMLButtonElement>('[data-scenaro-choice]');
        if (!choiceEl || choiceEl.disabled) return;
        const choice = choiceEl.dataset.scenaroChoice;
        if (choice === 'chat') this.chooseChat();
        if (choice === 'immersive') this.chooseImmersive();
      });
      document.body.appendChild(shell);
      this.dock = shell;
      avoidShopifyPreviewBar(shell);
      const width = Math.ceil(shell.getBoundingClientRect().width);
      shell.style.setProperty('--scenaro-closed', `${width}px`);
      return;
    }

    if (!button.style.position) {
      Object.assign(button.style, {
        position: 'fixed',
        right: '20px',
        bottom: 'calc(20px + var(--scenaro-preview-bar-height, 0px))',
        zIndex: '2147483640',
      });
    }
    document.body.appendChild(button);
    avoidShopifyPreviewBar(button);
  }

  private mountProductLauncher() {
    const shopifyPage = (window as Window & { ShopifyAnalytics?: { meta?: { page?: { pageType?: string } } } }).ShopifyAnalytics?.meta?.page?.pageType;
    const onProduct =
      document.body.classList.contains('catalog-product-view') ||
      document.body.classList.contains('template-product') ||
      shopifyPage === 'product';
    if (!onProduct) return;

    const anchor =
      document.querySelector<HTMLElement>('#product-addtocart-button') ||
      document.querySelector<HTMLElement>('form[action*="/cart/add"] [type="submit"]');
    if (!anchor?.parentElement) {
      console.warn('[Scenaro] Product page found, add-to-cart anchor missing');
      return;
    }

    const button = this.launcherRoot('product', this.launcherLabel('product', defaultLabels().askAdvice));
    button.addEventListener('click', () => {
      const form = document.querySelector<HTMLElement>('#product_addtocart_form, form[action*="/cart/add"]');
      void this.open({
        metadata: {
          entry: 'product',
          page: location.href,
          product_sku: form?.getAttribute('data-product-sku') || undefined,
        },
      });
    });
    if (this.scriptEl?.dataset.productPlacement === 'after') {
      anchor.insertAdjacentElement('afterend', button);
    } else {
      anchor.parentElement.insertBefore(button, anchor);
    }
  }

  private mountSearchLauncher() {
    const form =
      document.querySelector<HTMLElement>('#search_mini_form') ||
      document.querySelector<HTMLElement>('form[action*="/search"]');
    if (!form) {
      console.warn('[Scenaro] Search entry enabled, search form not found');
      return;
    }

    const button = this.createLauncherButton(this.launcherLabel('search', 'Scenaro'), 'search');
    button.dataset.scenaroLauncher = 'search';
    button.style.marginLeft = '8px';
    button.addEventListener('click', (event) => {
      event.preventDefault();
      const input = form.querySelector<HTMLInputElement>('input[type="search"], input[name="q"]');
      void this.open({
        metadata: {
          entry: 'search',
          page: location.href,
          query: input?.value || undefined,
        },
      });
    });
    form.appendChild(button);
  }

  private launcherLabel(kind: 'floating' | 'product' | 'search', fallback: string): string {
    const value = kind === 'floating'
      ? this.scriptEl?.dataset.floatingLabel
      : kind === 'product'
        ? this.scriptEl?.dataset.productLabel
        : this.scriptEl?.dataset.searchLabel;
    return value && value.trim() !== '' ? value.trim() : fallback;
  }

  /** Custom markup from <template id="scenaro-button-floating|product">, otherwise the integrated button. */
  private launcherRoot(kind: 'floating' | 'product', label: string): HTMLElement {
    const template = document.getElementById(`scenaro-button-${kind}`) as HTMLTemplateElement | null;
    const custom = template?.content?.firstElementChild;
    if (custom) {
      const node = custom.cloneNode(true) as HTMLElement;
      node.dataset.scenaroLauncher = kind;
      return node;
    }
    return this.createLauncherButton(label, kind);
  }

  private createLauncherButton(label: string, kind: 'floating' | 'product' | 'search'): HTMLButtonElement {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = label;
    button.dataset.scenaroLauncher = kind;
    const onMagentoProduct = kind === 'product' && detectStorefront() === 'magento';
    if (onMagentoProduct) {
      button.className = 'action secondary';
      button.style.width = '100%';
      button.style.marginBottom = '12px';
      this.matchStoreButton(button, kind);
      return button;
    }
    if (kind === 'floating') {
      this.dressFloatingButton(button, label);
      return button;
    }
    Object.assign(button.style, {
      display: 'inline-flex',
      alignItems: 'center',
      justifyContent: 'center',
      minHeight: '44px',
      padding: '0 18px',
      border: '1px solid rgba(0, 0, 0, 0.2)',
      borderRadius: '2px',
      background: 'transparent',
      color: 'inherit',
      font: 'inherit',
      fontWeight: '600',
      cursor: 'pointer',
      width: kind === 'product' ? '100%' : 'auto',
      margin: kind === 'product' ? '0 0 12px' : '0',
    });
    this.matchStoreButton(button, kind);
    return button;
  }

  /** White pill. Static mark; the elastic loop stays in the cover iframe. */
  private dressFloatingButton(button: HTMLButtonElement, label: string) {
    ensureChooserStyles();
    button.classList.add('scenaro-glass-launcher');
    button.textContent = '';
    const ink = this.buttonTone() === 'black' ? '#ffffff' : '#1a1820';
    const mark = document.createElement('span');
    mark.className = 'scenaro-launcher-mark';
    mark.innerHTML = launcherMarkSvg(ink);
    Object.assign(mark.style, {
      display: 'inline-flex',
      alignItems: 'center',
      justifyContent: 'center',
      width: '18.3px',
      height: '16px',
      flex: '0 0 auto',
    });
    const text = document.createElement('span');
    text.textContent = label;
    text.style.whiteSpace = 'nowrap';
    const chevron = document.createElement('span');
    chevron.className = 'scenaro-dock-chevron';
    chevron.innerHTML = '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" aria-hidden="true"><path d="M4 6.5 8 10.5 12 6.5" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round"/></svg>';
    button.append(mark, text, chevron);
    Object.assign(button.style, {
      display: 'inline-flex',
      alignItems: 'center',
      gap: '8px',
      height: '44px',
      padding: '0 16px 0 14px',
      border: '1px solid transparent',
      borderRadius: '999px',
      cursor: 'pointer',
      color: 'inherit',
      font: '500 14px/1 Sora, Inter, system-ui, sans-serif',
      letterSpacing: '-.03em',
      whiteSpace: 'nowrap',
    });
  }

  /** Copy the live add-to-cart button so the launcher matches the theme without filled-in fields. */
  private matchStoreButton(button: HTMLButtonElement, kind: 'floating' | 'product' | 'search') {
    if (this.scriptEl?.dataset.matchTheme === '0') return;
    const source = this.findStoreButton(button);
    if (!source) return;
    const style = getComputedStyle(source);
    const keys = [
      'backgroundColor',
      'color',
      'borderRadius',
      'borderTopWidth',
      'borderRightWidth',
      'borderBottomWidth',
      'borderLeftWidth',
      'borderTopStyle',
      'borderRightStyle',
      'borderBottomStyle',
      'borderLeftStyle',
      'borderTopColor',
      'borderRightColor',
      'borderBottomColor',
      'borderLeftColor',
      'fontFamily',
      'fontWeight',
      'fontSize',
      'letterSpacing',
      'textTransform',
      'paddingTop',
      'paddingBottom',
      'paddingLeft',
      'paddingRight',
      'minHeight',
      'lineHeight',
    ] as const;
    for (const key of keys) {
      button.style[key] = style[key];
    }
    if (style.backgroundImage && style.backgroundImage !== 'none') {
      button.style.backgroundImage = style.backgroundImage;
    }
    if (kind === 'product') {
      button.style.width = '100%';
      button.style.marginBottom = '12px';
    }
  }

  private findStoreButton(except: HTMLElement): HTMLElement | null {
    const selectors = [
      '#product-addtocart-button',
      'form[action*="/cart/add"] button[type="submit"]',
      'button[name="add"]',
      '.product-form__submit',
      '.action.primary',
    ];
    for (const selector of selectors) {
      const nodes = document.querySelectorAll<HTMLElement>(selector);
      for (const node of nodes) {
        if (node !== except && !node.dataset.scenaroLauncher) return node;
      }
    }
    return null;
  }

  private setLaunchersHidden(hidden: boolean) {
    document.querySelectorAll<HTMLElement>('[data-scenaro-launcher]').forEach((node) => {
      const dock = node.closest('.scenaro-dock');
      const target = dock instanceof HTMLElement ? dock : node;
      target.style.visibility = hidden ? 'hidden' : '';
    });
  }

  /** Page blocks leave, then the experience iframe fills the window. */
  private async mountTakeover(iframe: HTMLIFrameElement, sessionId: number): Promise<void> {
    this.setLaunchersHidden(true);
    const session = beginPageTakeover();
    if (sessionId !== this.sessionId) {
      await session.restore();
      return;
    }
    this.takeover = session;
    this.iframe = iframe;
    this.isFullscreenAttachment = true;
    Object.assign(iframe.style, {
      margin: '0',
      opacity: '0',
      background: '#fff',
      overscrollBehavior: 'none',
      transition: 'none',
      zIndex: '2147483645',
    });
    placeFixedBox(iframe);
    const ready = whenIframeReady(iframe);
    document.documentElement.appendChild(iframe);
    this.startViewportListeners();
    await session.play();
    if (sessionId !== this.sessionId || this.takeover !== session) return;
    this.holdHostPage();
    await ready;
    if (sessionId !== this.sessionId || this.takeover !== session) return;
    await prepareExperience(iframe);
    if (sessionId !== this.sessionId || this.takeover !== session) return;
    await session.fadeCoverOut();
    if (sessionId !== this.sessionId || this.takeover !== session) return;
    presentExperience(iframe);
  }

  private async dismissTakeover(
    session: PageTakeoverSession,
    iframe: HTMLIFrameElement | null,
  ): Promise<void> {
    session.seal();
    iframe?.remove();
    await session.restore();
    this.releasePinnedHost();
    this.setLaunchersHidden(false);
  }

  /** Right-hand panel. The experience fits the visible part, then the window after a click. */
  private mountDockedPanel(iframe: HTMLIFrameElement) {
    const overlay = document.createElement('div');
    overlay.id = 'scenaro-overlay';
    Object.assign(overlay.style, {
      position: 'fixed',
      inset: '0',
      display: 'block',
      background: 'rgba(0, 0, 0, 0.5)',
      zIndex: '2147483645',
      opacity: '0',
      transition: 'opacity 480ms cubic-bezier(0.22, 1, 0.36, 1)',
    });
    // Dawn (and similar themes) set `div:empty { display: none }`.
    overlay.appendChild(document.createElement('span'));
    overlay.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      if (this.panelMode !== 'full') this.close();
    });
    document.body.appendChild(overlay);
    this.overlay = overlay;

    const panel = document.createElement('aside');
    panel.id = 'scenaro-panel';
    panel.setAttribute('aria-label', 'Scenaro');
    Object.assign(panel.style, {
      position: 'fixed',
      top: '0',
      left: '0',
      width: '100%',
      height: '100%',
      zIndex: '2147483646',
      background: '#fff',
      boxShadow: '-24px 0 64px rgba(0, 0, 0, 0.35)',
      transform: 'translateX(100%)',
      transition: `transform ${PANEL_SLIDE_MS}ms cubic-bezier(0.22, 1, 0.36, 1)`,
      willChange: 'transform',
    });

    Object.assign(iframe.style, {
      position: 'absolute',
      inset: '0',
      width: `${DOCKED_SHARE}%`,
      height: '100%',
      zIndex: '0',
      // The docked iframe must not take the click. The catcher expands the panel first.
      pointerEvents: 'none',
    });


    const catcher = document.createElement('div');
    Object.assign(catcher.style, {
      position: 'absolute',
      inset: '0',
      zIndex: '1',
      display: 'block',
      cursor: 'pointer',
      background: 'transparent',
    });
    // Not :empty, so theme rules like Dawn's `div:empty { display: none }` cannot hide it.
    catcher.appendChild(document.createElement('span'));
    catcher.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      this.expandPanel(catcher);
    });

    panel.append(iframe, catcher);
    document.body.appendChild(panel);
    this.panel = panel;
    this.panelMode = 'docked';
    this.setLaunchersHidden(true);
    this.setParentScrollbarsHidden(true);

    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        panel.style.transform = `translateX(${100 - DOCKED_SHARE}%)`;
        overlay.style.opacity = '1';
      });
    });
  }

  /** No loader covers this panel, so the entrance starts once the slide is over. */
  private async presentDockedPanel(iframe: HTMLIFrameElement): Promise<void> {
    await Promise.all([whenIframeReady(iframe), wait(PANEL_SLIDE_MS)]);
    if (this.iframe !== iframe) return;
    await prepareExperience(iframe);
  }

  private expandPanel(catcher: HTMLElement) {
    if (!this.panel || this.panelMode === 'full') return;
    this.panelMode = 'full';
    this.isFullscreenAttachment = true;
    if (this.iframe) {
      this.iframe.style.width = '100%';
      this.iframe.style.pointerEvents = 'auto';
    }
    this.panel.style.transform = 'translateX(0%)';
    catcher.remove();
    const panel = this.panel;
    panel.addEventListener('transitionend', () => {
      if (this.panel === panel && this.panelMode === 'full') this.startViewportListeners();
    }, { once: true });
  }

  private handleMessage(event: MessageEvent) {
      if (!isIframeMessage(event, this.iframe) || !isWidgetPayload(event.data)) return;
      const payload = event.data;

      // Check if this is a capability request
      if (payload.type === 'SCENARO_CAPABILITY_REQUEST') {
          this.handleCapabilityRequest(payload as CapabilityRequest);
          return;
      }

      // Check if this is a cart CRUD request
      const cartRequestTypes = [
          'SCENARO_CART_LIST_REQUEST',
          'SCENARO_CART_ADD_REQUEST',
          'SCENARO_CART_UPDATE_REQUEST',
          'SCENARO_CART_REMOVE_REQUEST',
          'SCENARO_CART_CLEAR_REQUEST'
      ];
      
      if (cartRequestTypes.includes(payload.type)) {
          const cartPayload = payload as CartRequest;
          // Forward cart request to engine; if engine not ready, send error response so iframe does not timeout
          if (this.engine && typeof this.engine.handleCartRequest === 'function') {
              this.engine.handleCartRequest(cartPayload);
          } else {
              console.warn('[Scenaro] Engine does not support cart requests');
              this.sendCartErrorToIframe(cartPayload.requestId, 'Cart engine not ready');
          }
          return;
      }
      
      if (payload.type === 'SCENARO_SESSION_STATE') {
          this.experienceActive = payload.active === true;
          if (this.experienceActive) {
              this.acquireWakeLock();
              this.startWakeLockVisibilityReacquire();
              const conversationId = payload.conversationId?.trim() ?? '';
              const userId = payload.userId == null ? '' : String(payload.userId).trim();
              if (conversationId && userId) void this.stampCart(conversationId, userId);
          } else {
              this.stopWakeLockVisibilityReacquire();
              this.releaseWakeLock();
          }
          return;
      }

      switch (payload.type) {
          case 'SCENARO_READY':
              console.log('[Scenaro] Iframe is ready');
              this.emit('ready');
              // Send metadata to iframe when it's ready
              this.sendMetadataToIframe();
              if (this.engine) {
                  this.engine.connect();
              }
              break;
          case 'SCENARO_END':
              this.emit('end', payload.data);
              if (this.engine) {
                  this.engine.onEnd();
              }
              this.close();
              break;
          case 'SCENARO_REDIRECT':
              const url = payload.url && redirectUrl(payload.url, window.location.href);
              if (url) {
                  window.location.href = url;
              }
              break;
      }
  }

  private shopExternalId(): string {
    const customerId = (this.scriptEl?.dataset.shopCustomerId || '').trim();
    if (!customerId || customerId === '0') return '';
    const platform = detectStorefront();
    if (platform !== 'shopify' && platform !== 'magento') return '';
    return `${platform}:${customerId}`;
  }

  private sendMetadataToIframe() {
    const metadata = { ...this.metadata };
    const externalId = this.shopExternalId();
    if (externalId) metadata.externalId = externalId;
    if (this.iframe && Object.keys(metadata).length > 0) {
      postToIframe(this.iframe, {
        type: 'SCENARO_METADATA',
        metadata
      });
    }
  }

  /** Puts the open conversation on the cart. A later theme add keeps the attributes. */
  private async stampCart(conversationId: string, userId: string): Promise<void> {
    if (!this.publicationId) return;
    const key = `${conversationId}:${userId}:${this.publicationId}`;
    if (this.stampedConversation === key) return;
    const engine = this.engine as { markConversation?: (mark: { userId: string; conversationId: string; publicationId: string }) => Promise<void> } | null;
    if (!engine || typeof engine.markConversation !== 'function') return;
    this.stampedConversation = key;
    try {
      await engine.markConversation({ userId, conversationId, publicationId: this.publicationId });
    } catch (error) {
      this.stampedConversation = '';
      console.warn('[Scenaro] cart mark skipped', error);
    }
  }

  /** Send cart error response to iframe when engine is not available (avoids iframe timeout). */
  private sendCartErrorToIframe(requestId: string, error: string): void {
    if (this.iframe?.contentWindow) {
      postToIframe(this.iframe, {
        type: 'SCENARO_CART_RESPONSE',
        requestId,
        success: false,
        error
      });
    }
  }

  public updateMetadata(metadata: Record<string, any>) {
    this.metadata = { ...this.metadata, ...metadata };
    // Send updated metadata to iframe if it's already open
    if (this.iframe) {
      this.sendMetadataToIframe();
    }
  }

  private handleLanguageChange() {
    // Get current language from localStorage or detect from browser
    const savedLanguage = localStorage.getItem('preferredLanguage');
    const browserLang = navigator.language || (navigator as any).userLanguage;
    const language = savedLanguage || (browserLang.startsWith('fr') ? 'fr' : 'en');
    
    // Update metadata with language
    this.updateMetadata({ language });
  }

  private buttonTone(): 'black' | 'white' {
    return (this.scriptEl?.dataset.buttonTone || '').trim().toLowerCase() === 'black' ? 'black' : 'white';
  }

  private copy() {
    return assistantCopy(
      this.scriptEl?.dataset ?? {},
      this.launcherLabel('floating', defaultLabels().adviser),
    );
  }

  private mountChooser() {
    this.dismissChooser();
    if (this.dock) {
      this.openDock();
      return;
    }
    const wide = isWideChooser();
    const copy = this.copy();
    const chooser = buildChooser(copy, wide ? 'popup' : 'sheet');
    chooser.addEventListener('click', (event) => {
      const target = event.target as HTMLElement | null;
      const choiceEl = target?.closest<HTMLButtonElement>('[data-scenaro-choice]');
      if (!choiceEl || choiceEl.disabled) return;
      const choice = choiceEl.dataset.scenaroChoice;
      if (choice === 'chat') this.chooseChat();
      if (choice === 'immersive') this.chooseImmersive();
    });

    if (!wide) {
      const backdrop = document.createElement('div');
      backdrop.dataset.scenaroChrome = '1';
      Object.assign(backdrop.style, {
        position: 'fixed',
        inset: '0',
        zIndex: '2147483643',
        background: 'rgba(15, 14, 18, 0.42)',
        opacity: '0',
        transition: `opacity ${motionMs(280)}ms ease`,
      });
      backdrop.appendChild(document.createElement('span'));
      backdrop.addEventListener('click', () => this.dismissChooser());
      document.body.appendChild(backdrop);
      this.chooserBackdrop = backdrop;
      Object.assign(chooser.style, {
        position: 'fixed',
        left: '0',
        right: '0',
        bottom: '0',
        zIndex: '2147483644',
      });
      document.body.appendChild(chooser);
      requestAnimationFrame(() => {
        backdrop.style.opacity = '1';
        chooser.style.opacity = '1';
        chooser.style.transform = 'translateY(0)';
      });
    } else {
      const anchor = this.floatingButton?.getBoundingClientRect();
      const right = anchor ? Math.max(16, window.innerWidth - anchor.right) : 20;
      const bottom = anchor ? Math.max(16, window.innerHeight - anchor.top + 12) : 76;
      Object.assign(chooser.style, {
        position: 'fixed',
        right: `${right}px`,
        bottom: `${bottom}px`,
        zIndex: '2147483644',
      });
      document.body.appendChild(chooser);
      requestAnimationFrame(() => {
        chooser.style.opacity = '1';
        chooser.style.transform = 'translateY(0)';
      });
    }

    this.chooser = chooser;
    if (this.floatingButton) this.floatingButton.setAttribute('aria-expanded', 'true');
    const first = chooser.querySelector<HTMLButtonElement>('button');
    first?.focus();

    this.onChooserKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') this.dismissChooser();
    };
    window.addEventListener('keydown', this.onChooserKey);
    if (wide) {
      this.onChooserOutside = (event: MouseEvent) => {
        const target = event.target as Node | null;
        if (!target || chooser.contains(target) || this.floatingButton?.contains(target)) return;
        this.dismissChooser();
      };
      window.addEventListener('mousedown', this.onChooserOutside);
    }
  }

  private openDock() {
    if (!this.dock) return;
      this.dock.classList.add('is-open');
      this.floatingButton?.setAttribute('aria-expanded', 'true');
      const choices = this.dock.querySelector<HTMLElement>('.scenaro-dock-choices');
      if (choices) choices.inert = false;
    this.onChooserKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') this.dismissChooser();
    };
    this.onChooserOutside = (event: MouseEvent) => {
      const target = event.target as Node | null;
      if (!target || this.dock?.contains(target)) return;
      this.dismissChooser();
    };
    window.addEventListener('keydown', this.onChooserKey);
    window.addEventListener('mousedown', this.onChooserOutside);
  }

  private dismissChooser() {
    if (this.onChooserKey) window.removeEventListener('keydown', this.onChooserKey);
    if (this.onChooserOutside) window.removeEventListener('mousedown', this.onChooserOutside);
    this.onChooserKey = null;
    this.onChooserOutside = null;
    const choices = this.dock?.querySelector<HTMLElement>('.scenaro-dock-choices');
    if (choices) choices.inert = true;
    this.dock?.classList.remove('is-open');
    this.chooser?.remove();
    this.chooserBackdrop?.remove();
    this.chooser = null;
    this.chooserBackdrop = null;
    if (this.floatingButton) this.floatingButton.setAttribute('aria-expanded', 'false');
  }

  private chooseChat() {
    this.dismissChooser();
    const wide = isWideChooser();
    const publicationId = (this.scriptEl?.dataset.chatPublicationId || '').trim();
    this.metadata = { ...this.metadata, entry: 'floating', mode: 'text', page: location.href };
    if (!publicationId) {
      this.mountChatWaiting(wide);
      return;
    }
    this.nextShell = wide ? 'chat' : 'fade';
    this.nextChat = true;
    void this.open({
      publicationId,
      metadata: { entry: 'floating', mode: 'text', page: location.href },
    });
  }

  private chooseImmersive() {
    this.dismissChooser();
    this.nextShell = isWideChooser() ? 'takeover' : 'fade';
    this.nextChat = false;
    void this.open({ metadata: { entry: 'floating', mode: 'immersive', page: location.href } });
  }

  /** Right-hand chat column. The page stays in place. */
  private mountChatPanel(iframe: HTMLIFrameElement | null) {
    const ms = motionMs(240);
    ensureChooserStyles();
    const overlay = document.createElement('div');
    overlay.id = 'scenaro-overlay';
    Object.assign(overlay.style, {
      position: 'fixed',
      inset: '0',
      display: 'block',
      background: 'rgba(26, 24, 32, 0.18)',
      zIndex: '2147483645',
      opacity: '0',
      transition: `opacity ${ms}ms ease`,
    });
    overlay.appendChild(document.createElement('span'));
    overlay.addEventListener('click', (event) => {
      event.preventDefault();
      this.close();
    });
    document.body.appendChild(overlay);
    this.overlay = overlay;

    const panel = document.createElement('aside');
    panel.id = 'scenaro-panel';
    panel.className = 'scenaro-glass-panel';
    panel.setAttribute('aria-label', this.copy().name);
    Object.assign(panel.style, {
      position: 'fixed',
      top: '0',
      right: '0',
      width: '40vw',
      height: '100%',
      zIndex: '2147483646',
      transform: 'translateX(100%)',
      transition: `transform ${ms}ms cubic-bezier(0.22, 1, 0.36, 1)`,
      overflow: 'hidden',
      backdropFilter: 'none',
    });
    panel.style.setProperty('-webkit-backdrop-filter', 'none');
    let waiting: HTMLElement | null = null;
    if (iframe) {
      Object.assign(iframe.style, {
        position: 'absolute',
        inset: '0',
        width: '100%',
        height: '100%',
        zIndex: '0',
        opacity: '0',
        pointerEvents: 'auto',
        transition: `opacity ${motionMs(LOADER_FADE_MS)}ms ease`,
      });
      panel.appendChild(iframe);
    } else {
      waiting = buildWaiting(this.copy());
      waiting.style.visibility = 'hidden';
      panel.appendChild(waiting);
    }
    const cover = createLoaderFrame('parent');
    panel.append(cover);
    document.body.appendChild(panel);
    this.panel = panel;
    this.panelMode = 'full';
    this.setLaunchersHidden(true);
    let settled = false;
    requestAnimationFrame(() => {
      overlay.style.opacity = '1';
      if (settled) return;
      panel.style.transform = 'translateX(0)';
    });
    void this.playPanelLoader(panel, cover, iframe, waiting, ms, () => {
      settled = true;
    });
  }

  /** The cover iframe only paints once the slide transform is gone. */
  private async playPanelLoader(
    panel: HTMLElement,
    cover: HTMLIFrameElement,
    iframe: HTMLIFrameElement | null,
    waiting: HTMLElement | null,
    openMs: number,
    settle: () => void,
  ) {
    await wait(openMs);
    if (this.panel !== panel) return;
    settle();
    panel.style.transition = 'none';
    panel.style.transform = 'none';
    cover.style.opacity = '1';
    void panel.offsetWidth;
    await wait(50);
    if (this.panel !== panel) return;
    const ready = iframe ? whenIframeReady(iframe) : Promise.resolve();
    await playLoader(cover, motionMs(LOADER_HOLD_MS), 0, true);
    await ready;
    if (this.panel !== panel) return;
    if (iframe) await prepareExperience(iframe);
    if (waiting) waiting.style.visibility = '';
    await fadeLoader(cover, motionMs(LOADER_FADE_MS));
    if (this.panel !== panel) return;
    cover.remove();
    if (iframe) presentExperience(iframe);
  }

  private mountChatWaiting(wide: boolean) {
    if (wide) {
      this.mountChatPanel(null);
      return;
    }
    const veil = document.createElement('div');
    veil.dataset.scenaroChrome = '1';
    Object.assign(veil.style, {
      position: 'fixed',
      inset: '0',
      zIndex: '2147483646',
      background: '#fff',
    });
    const waiting = buildWaiting(this.copy());
    waiting.style.visibility = 'hidden';
    const cover = createLoaderFrame('parent', undefined, 'large');
    veil.append(waiting, cover);
    document.documentElement.appendChild(veil);
    this.fadeVeil = veil;
    this.setLaunchersHidden(true);
    void this.playMobileLoader(cover, null, waiting, veil);
  }

  /** Mobile: same loader as the desktop cover, then the iframe. No block sweep. */
  private async mountFade(iframe: HTMLIFrameElement, sessionId: number): Promise<void> {
    this.setLaunchersHidden(true);
    const cover = createLoaderFrame('viewport', this.chatEmbed ? undefined : IMMERSIVE_LOADER_STATUS);
    cover.style.zIndex = '2147483647';
    this.fadeVeil = cover;
    this.iframe = iframe;
    this.isFullscreenAttachment = true;
    Object.assign(iframe.style, {
      margin: '0',
      opacity: '0',
      background: '#fff',
      overscrollBehavior: 'none',
      zIndex: '2147483646',
      transition: `opacity ${motionMs(LOADER_FADE_MS)}ms ease`,
    });
    placeFixedBox(iframe);
    this.holdHostPage();
    const ready = whenIframeReady(iframe);
    document.documentElement.appendChild(cover);
    document.documentElement.appendChild(iframe);
    this.startViewportListeners();
    await this.playMobileLoader(cover, iframe, null, cover, sessionId, ready);
  }

  /** Full-screen loader, then the iframe or the waiting line. Same clock as the panel. */
  private async playMobileLoader(
    cover: HTMLIFrameElement,
    iframe: HTMLIFrameElement | null,
    waiting: HTMLElement | null,
    veil: HTMLElement,
    sessionId = this.sessionId,
    ready: Promise<void> = Promise.resolve(),
  ) {
    await playLoader(cover, motionMs(LOADER_HOLD_MS), motionMs(LOADER_FADE_MS), true);
    await ready;
    if (sessionId !== this.sessionId || this.fadeVeil !== veil) return;
    if (iframe) await prepareExperience(iframe);
    if (waiting) waiting.style.visibility = '';
    await fadeLoader(cover, motionMs(LOADER_FADE_MS));
    if (sessionId !== this.sessionId || this.fadeVeil !== veil) return;
    cover.remove();
    if (this.fadeVeil === veil && iframe) this.fadeVeil = null;
    if (iframe) presentExperience(iframe);
  }
}

function wait(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => window.setTimeout(resolve, ms));
}

// Auto-initialize on load
if (typeof window !== 'undefined') {
    // Wait for DOM to be ready if needed, or just run
    new ScenaroWidget();
}
