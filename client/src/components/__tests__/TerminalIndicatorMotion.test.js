// @vitest-environment jsdom
import { beforeAll, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const INDICATOR = /terminal-(dot|tab)-(busy|finished)/;
const styles = [];
const reducedMotion = [];
const keyframes = new Map();

beforeAll(() => {
  const style = document.createElement('style');
  style.textContent = readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), '../../styles/global.css'), 'utf8');
  document.head.appendChild(style);
  for (const rule of style.sheet.cssRules) {
    if (rule.selectorText) styles.push(rule);
    else if (rule.media?.mediaText.includes('prefers-reduced-motion')) reducedMotion.push(...rule.cssRules);
    else if (rule.name) keyframes.set(rule.name, [...rule.cssRules]);
  }
});

const selectorsOf = rule => rule.selectorText.split(',').map(s => s.trim());
const declared = (rules, selector, property) => rules
  .filter(rule => selectorsOf(rule).includes(selector))
  .map(rule => rule.style.getPropertyValue(property))
  .filter(Boolean)
  .at(-1) ?? '';
const animationName = selector => declared(styles, selector, 'animation').split(/\s+/)[0];
const framesOf = name => (keyframes.get(name) ?? []).map(frame => frame.style);
const transformsOf = name => framesOf(name).map(frame => frame.getPropertyValue('transform')).join(' ');
const animated = () => [...new Set(styles.flatMap(selectorsOf))]
  .filter(selector => INDICATOR.test(selector) && animationName(selector));

describe('terminal activity indicators', () => {
  it('orbits an arc around a working dot', () => {
    expect(transformsOf(animationName('span.terminal-dot-busy::after'))).toContain('rotate');
    expect(declared(styles, 'span.terminal-dot-busy::after', 'border-top-color')).toBe('var(--accent)');
  });

  it('shrinks the working dot inside its arc, over the inline colour and glow', () => {
    const priority = property => styles
      .filter(rule => selectorsOf(rule).includes('span.terminal-dot-busy') && rule.style.getPropertyValue(property))
      .map(rule => rule.style.getPropertyPriority(property))
      .at(-1);
    expect(declared(styles, 'span.terminal-dot-busy', 'background-clip')).toBe('content-box');
    expect(priority('background-clip')).toBe('important');
    expect(priority('box-shadow')).toBe('important');
  });

  it('sends a one-shot sonar ping out of a finished dot', () => {
    expect(transformsOf(animationName('span.terminal-dot-finished::after'))).toContain('scale');
    expect(declared(styles, 'span.terminal-dot-finished::after', 'animation')).not.toContain('infinite');
    expect(declared(styles, 'span.terminal-dot-finished', 'animation')).not.toContain('infinite');
  });

  it('sweeps the underline of a working tab and draws a finished one once', () => {
    expect(transformsOf(animationName('.terminal-tab-busy::after'))).toContain('translateX');
    expect(declared(styles, '.terminal-tab-busy::after', 'animation')).toContain('infinite');
    // Easing applies between each pair of frames, so anything else stalls mid-sweep.
    expect(declared(styles, '.terminal-tab-busy::after', 'animation')).toContain(' linear ');
    expect(transformsOf(animationName('.terminal-tab-finished::after'))).toContain('scaleX');
    expect(declared(styles, '.terminal-tab-finished::after', 'animation')).not.toContain('infinite');
  });

  it('keeps the underline inside the tab, where the tab strip does not clip it', () => {
    for (const selector of ['.terminal-tab-busy::after', '.terminal-tab-finished::after']) {
      // The strip hides overflow and is exactly as tall as a tab, whose border is 1px.
      expect(parseFloat(declared(styles, selector, 'bottom'))).toBeGreaterThanOrEqual(-1);
    }
  });

  it('moves indicators with transform and opacity only', () => {
    const properties = animated()
      .filter(selector => !selector.startsWith('svg'))
      .flatMap(selector => framesOf(animationName(selector)).flatMap(frame => Array.from(frame)));
    expect(properties.length).toBeGreaterThan(0);
    expect([...new Set(properties)].filter(p => p !== 'transform' && p !== 'opacity')).toEqual([]);
  });

  it('holds every indicator still for people who ask for less motion', () => {
    const moving = animated();
    expect(moving.length).toBeGreaterThan(0);
    expect(moving.filter(selector => declared(reducedMotion, selector, 'animation') !== 'none')).toEqual([]);
  });

  it('keeps a pulse on the assistant icon, which cannot draw an arc', () => {
    expect(animationName('svg.terminal-dot-busy')).toBe('terminalPulse');
  });

  it('animates phase-track-pulse with compositor-only properties (transform/opacity)', () => {
    const phaseCss = readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), '../phase-track.css'), 'utf8');
    const match = phaseCss.match(/@keyframes\s+phase-track-pulse\s*\{([\s\S]*?)\}\s*\}/);
    expect(match).not.toBeNull();
    const props = [...match[1].matchAll(/([a-z-]+)\s*:/gi)].map(m => m[1].toLowerCase());
    expect(props.length).toBeGreaterThan(0);
    expect(props.filter(p => p !== 'transform' && p !== 'opacity')).toEqual([]);
  });

  it('pauses animations when the page is hidden', () => {
    const hiddenRule = styles.find(rule => rule.selectorText.includes('html[data-page-hidden="true"]'));
    expect(hiddenRule).toBeDefined();
    expect(hiddenRule.style.getPropertyValue('animation-play-state')).toBe('paused');
  });
});
