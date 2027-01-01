// @vitest-environment jsdom
import { expect, it, vi } from 'vitest';
import { textPanel } from './text-panel';

it('keeps the mounted frame when minimized and delegates an explicit close', () => {
  const close = vi.fn();
  const frame = document.createElement('iframe');
  const panel = textPanel(frame, 'Guide', close);
  document.body.append(panel);
  const root = panel.shadowRoot!;
  const buttons = root.querySelectorAll('button');
  const section = root.querySelector('section')!;
  const original = frame.contentWindow;
  expect(original).toBeTruthy();
  buttons[0].click();
  expect(section.hidden).toBe(true);
  expect(close).not.toHaveBeenCalled();
  buttons[2].click();
  expect(section.hidden).toBe(false);
  expect(frame.contentWindow).toBe(original);
  buttons[1].click();
  expect(close).toHaveBeenCalledOnce();
  panel.remove();
});
