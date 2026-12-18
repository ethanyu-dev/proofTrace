import React, { useLayoutEffect, useState } from 'react';
import { Monitor, Moon, Sun } from 'lucide-react';
import './theme-switcher.css';

const storageKey = 'prooftrace-theme';
const choices = [
  { value: 'system', icon: Monitor, title: '跟随设备', label: 'System Theme' },
  { value: 'light', icon: Sun, title: '浅色', label: 'Light Theme' },
  { value: 'dark', icon: Moon, title: '深色', label: 'Dark Theme' },
] as const;
type Theme = (typeof choices)[number]['value'];

function readPreference(): Theme {
  try {
    const saved = window.localStorage.getItem(storageKey);
    if (saved === 'light' || saved === 'dark') return saved;
  } catch {
    // Storage can be blocked by browser privacy settings.
  }
  return 'system';
}

function syncFavicon(resolvedTheme: 'light' | 'dark', preference: Theme) {
  const link = document.querySelector<HTMLLinkElement>('link[rel="icon"]');
  if (!link) return;
  const target =
    preference === 'system'
      ? '/favicon.svg'
      : resolvedTheme === 'dark'
        ? '/favicon-dark.svg'
        : '/favicon-light.svg';
  if (link.getAttribute('href') !== target) {
    link.setAttribute('href', target);
  }
}

export function useTheme() {
  const [theme, setPreference] = useState(readPreference);

  useLayoutEffect(() => {
    const root = document.documentElement;
    // The token stylesheet takes over the early color-scheme set by index.html.
    root.style.removeProperty('color-scheme');
    if (theme !== 'system' || !window.matchMedia) {
      const resolved = theme === 'system' ? 'dark' : theme;
      root.dataset.theme = resolved;
      syncFavicon(resolved, theme);
      return;
    }
    const media = window.matchMedia('(prefers-color-scheme: dark)');
    const apply = ({ matches }: MediaQueryList | MediaQueryListEvent) => {
      const resolved = matches ? 'dark' : 'light';
      root.dataset.theme = resolved;
      syncFavicon(resolved, theme);
    };
    apply(media);
    if (media.addEventListener) {
      media.addEventListener('change', apply);
      return () => media.removeEventListener('change', apply);
    }
    media.addListener?.(apply);
    return () => media.removeListener?.(apply);
  }, [theme]);

  function setTheme(next: Theme) {
    setPreference(next);
    try {
      // Only persist explicit choices. A device change must never pin the theme.
      window.localStorage.setItem(storageKey, next);
    } catch {
      // The choice is still usable for the lifetime of this page.
    }
  }

  return { theme, setTheme };
}

export function ThemeSwitcher({ theme, setTheme }: ReturnType<typeof useTheme>) {
  return (
    <div className="g-segmented v-theme-switcher" role="group" aria-label="Theme switcher">
      {choices.map(({ value, icon: Icon, title, label }) => (
        <button key={value} type="button" title={title} aria-label={label}
          aria-pressed={theme === value} className={theme === value ? 'active' : ''}
          onClick={() => setTheme(value)}>
          <Icon size={14} aria-hidden="true" />
        </button>
      ))}
    </div>
  );
}
