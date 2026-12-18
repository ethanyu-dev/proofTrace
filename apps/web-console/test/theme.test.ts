// @vitest-environment jsdom
import { act, createElement, StrictMode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ThemeSwitcher, useTheme } from '../src/ThemeSwitcher';

function ConsoleTheme() {
  return createElement(ThemeSwitcher, useTheme());
}

function device(dark: boolean) {
  type Listener = (event: { matches: boolean }) => void;
  const listeners = new Set<Listener>();
  const media = {
    matches: dark,
    addEventListener: (name: string, fn: Listener) => name === 'change' && listeners.add(fn),
    removeEventListener: (name: string, fn: Listener) => name === 'change' && listeners.delete(fn),
  };
  vi.stubGlobal('matchMedia', (query: string) => {
    expect(query).toBe('(prefers-color-scheme: dark)');
    return media;
  });
  return {
    listeners,
    change(matches: boolean) {
      media.matches = matches;
      listeners.forEach(fn => fn({ matches }));
    },
  };
}

describe('console theme', () => {
  const key = 'prooftrace-theme';
  const html = document.documentElement;
  let host: HTMLDivElement;
  let root: Root;
  const render = () => act(() => root.render(createElement(StrictMode, null, createElement(ConsoleTheme))));
  const button = (name: string) => host.querySelector<HTMLButtonElement>(`[title="${name}"]`)!;
  const click = (name: string) => act(() => button(name).click());

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
    localStorage.removeItem(key);
    delete html.dataset.theme;
  });

  it('tracks device changes without writing a fixed theme and cleans up listeners', () => {
    const os = device(false);
    html.style.colorScheme = 'light';
    render();
    expect(html.style.colorScheme).toBe('');
    expect(html.dataset.theme).toBe('light');
    expect(button('跟随设备').getAttribute('aria-pressed')).toBe('true');
    expect(os.listeners.size).toBe(1);
    os.change(true);
    expect(html.dataset.theme).toBe('dark');
    expect(localStorage.getItem(key)).toBeNull();
    act(() => root.render(null));
    expect(os.listeners.size).toBe(0);
  });

  it('persists both manual choices and can return to the current device mode', () => {
    const os = device(true);
    render();
    expect(html.dataset.theme).toBe('dark');
    click('浅色');
    expect(html.dataset.theme).toBe('light');
    expect(localStorage.getItem(key)).toBe('light');
    expect(button('浅色').getAttribute('aria-pressed')).toBe('true');
    expect(os.listeners.size).toBe(0);
    click('深色');
    os.change(false);
    expect(html.dataset.theme).toBe('dark');
    expect(localStorage.getItem(key)).toBe('dark');
    click('跟随设备');
    expect(html.dataset.theme).toBe('light');
    expect(localStorage.getItem(key)).toBe('system');
    act(() => root.render(null));
    render();
    os.change(true);
    expect(html.dataset.theme).toBe('dark');
    expect(button('跟随设备').getAttribute('aria-pressed')).toBe('true');
    expect(host.querySelectorAll('[aria-pressed="true"]')).toHaveLength(1);
  });

  it.each(['dark', 'light'])('restores an existing %s preference', saved => {
    const os = device(saved !== 'dark');
    localStorage.setItem(key, saved);
    render();
    expect(html.dataset.theme).toBe(saved);
    expect(os.listeners.size).toBe(0);
  });

  it('keeps working with blocked storage', () => {
    const denied = () => { throw new DOMException('Storage disabled', 'SecurityError'); };
    vi.stubGlobal('localStorage', { getItem: denied, setItem: denied });
    device(false);
    render();
    expect(html.dataset.theme).toBe('light');
    click('深色');
    expect(html.dataset.theme).toBe('dark');
  });

  it('falls back safely for an unknown preference and missing matchMedia', () => {
    vi.stubGlobal('matchMedia', undefined);
    localStorage.setItem(key, 'unknown');
    render();
    expect(html.dataset.theme).toBe('dark');
    expect(button('跟随设备').getAttribute('aria-pressed')).toBe('true');
    click('浅色');
    expect(html.dataset.theme).toBe('light');
  });

  it('syncs the favicon link across light, dark, and system theme choices', () => {
    const icon = document.createElement('link');
    icon.rel = 'icon';
    icon.setAttribute('href', '/favicon.svg');
    document.head.append(icon);
    try {
      device(true);
      render();
      expect(icon.getAttribute('href')).toBe('/favicon.svg');
      click('浅色');
      expect(icon.getAttribute('href')).toBe('/favicon-light.svg');
      click('深色');
      expect(icon.getAttribute('href')).toBe('/favicon-dark.svg');
      click('跟随设备');
      expect(icon.getAttribute('href')).toBe('/favicon.svg');
    } finally {
      icon.remove();
    }
  });
});
