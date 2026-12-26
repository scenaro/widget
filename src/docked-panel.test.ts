// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ScenaroWidget } from './widget';
import { whenIframeReady } from './experience-transition';

const origin = 'https://experience.example';

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); document.body.innerHTML = ''; });

function openPanel() {
  const widget: any = Object.create(ScenaroWidget.prototype);
  const iframe = document.createElement('iframe');
  iframe.src = `${origin}/`;
  Object.assign(widget, { iframe, sessionId: 1, panelMode: 'docked', listeners: new Map() });
  void whenIframeReady(iframe);
  widget.mountDockedPanel(iframe);
  const send = vi.spyOn(iframe.contentWindow!, 'postMessage').mockImplementation(() => {});
  void widget.presentDockedPanel(iframe);
  const ready = () => window.dispatchEvent(new MessageEvent('message', {
    source: iframe.contentWindow, origin, data: { type: 'SCENARO_VIEW_READY' },
  }));
  return { widget, iframe, send, ready };
}

it('presents the experience as soon as it is ready and the panel has slid in', async () => {
  const { send, ready } = openPanel();
  ready();
  await vi.advanceTimersByTimeAsync(400);
  expect(send).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(200);
  expect(send).toHaveBeenCalledWith({ type: 'SCENARO_PRESENT' }, origin);
});

it('waits for the experience before presenting it', async () => {
  const { send, ready } = openPanel();
  await vi.advanceTimersByTimeAsync(3000);
  expect(send).not.toHaveBeenCalled();
  ready();
  await vi.advanceTimersByTimeAsync(100);
  expect(send).toHaveBeenCalledOnce();
});

it('does not present an experience closed in the meantime', async () => {
  const { widget, send, ready } = openPanel();
  widget.iframe = null;
  ready();
  await vi.advanceTimersByTimeAsync(1000);
  expect(send).not.toHaveBeenCalled();
});

it('fits the iframe to the visible part, then to the window once expanded', async () => {
  const { iframe } = openPanel();
  await vi.advanceTimersByTimeAsync(100);
  const panel = document.getElementById('scenaro-panel')!;
  const hidden = parseFloat(panel.style.transform.replace('translateX(', ''));
  expect(parseFloat(iframe.style.width) + hidden).toBeCloseTo(100);
  (panel.lastElementChild as HTMLElement).click();
  expect(iframe.style.width).toBe('100%');
  expect(iframe.style.pointerEvents).toBe('auto');
});
