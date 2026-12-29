// Check the actual desktop CSS. Composited native materials still need visual review.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
const css = readFileSync(new URL('../app/src/styles.css', import.meta.url), 'utf8');
function luminance(hex) {
  assert.match(hex, /^#[a-f0-9]{6}$/i);
  const [r, g, b] = hex.slice(1).match(/../g).map(pair => {
    const v = parseInt(pair, 16) / 255;
    return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
for (const selector of [':root', '[data-theme="dark"]']) {
  const block = css.split(selector + ' {')[1].split('}')[0];
  const colors = Object.fromEntries([...block.matchAll(/--([a-z-]+): (#[a-f0-9]{6});/gi)].map(m => [m[1], m[2]]));
  colors.white = '#ffffff';
  function check(text, surface, minimum) {
    const a = luminance(colors[text]);
    const b = luminance(colors[surface]);
    const ratio = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
    assert.ok(ratio >= minimum, [selector, text, surface, ratio.toFixed(2)].join(' '));
  }
  for (const fill of ['action', 'action-hover', 'action-pressed', 'danger-fill']) check('white', fill, 4.5);
  for (const surface of ['window', 'surface', 'sidebar', 'muted', 'background', 'popover']) {
    for (const text of ['foreground', 'action-text', 'muted-foreground', 'warning', 'danger', 'success']) check(text, surface, 4.5);
    for (const outline of ['focus-ring', 'control-border']) check(outline, surface, 3);
  }
}
console.log('Checked light and dark desktop color contrast.');
