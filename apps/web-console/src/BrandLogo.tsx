import React, { useId } from 'react';

interface BrandLogoProps {
  size?: number;
  theme?: 'auto' | 'light' | 'dark';
}

const PALETTES = {
  auto: {
    ink: 'var(--ds-brand-ink)',
    guide: 'var(--ds-brand-guide)',
    accentStart: 'var(--ds-brand-accent)',
    accentEnd: 'var(--ds-brand-accent-end)',
  },
  light: {
    ink: '#14171F',
    guide: 'rgba(20, 23, 31, 0.22)',
    accentStart: '#0068D6',
    accentEnd: '#0EA5A4',
  },
  dark: {
    ink: '#F2F5FA',
    guide: 'rgba(242, 245, 250, 0.28)',
    accentStart: '#66B2FF',
    accentEnd: '#2DD4BF',
  },
} as const;

/**
 * ProofTrace "Replay P-Core" geometric brand mark.
 * Automatically adapts between `[data-theme="dark"]` and `[data-theme="light"]` via Geist CSS tokens.
 */
export const BrandLogo: React.FC<BrandLogoProps> = ({ size = 24, theme = 'auto' }) => {
  const gradId = `pt-logo-grad-${useId().replace(/:/g, '')}`;
  const palette = PALETTES[theme];

  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 32 32"
      fill="none"
      role="img"
      aria-label="ProofTrace"
      className="v-brand-svg"
    >
      <defs>
        <linearGradient id={gradId} x1="12" y1="8" x2="26" y2="26" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor={palette.accentStart} />
          <stop offset="100%" stopColor={palette.accentEnd} />
        </linearGradient>
      </defs>
      {/* Subtle trace continuation guide */}
      <path
        d="M18.2 22.3H22.2C24.35 22.3 26 23.75 26 25.8"
        stroke={palette.guide}
        strokeWidth="2"
        strokeLinecap="round"
      />
      {/* Open geometric P trace ribbon */}
      <path
        d="M7.5 26.5V7.8C7.5 6.53 8.53 5.5 9.8 5.5H17.6C22.24 5.5 26 9.26 26 13.9C26 18.54 22.24 22.3 17.6 22.3H12.4"
        stroke={palette.ink}
        strokeWidth="2.9"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      {/* Replay Proof play core */}
      <path
        d="M14.3 10.7C14.3 10.16 14.89 9.83 15.35 10.11L20.45 13.21C20.89 13.48 20.89 14.12 20.45 14.39L15.35 17.49C14.89 17.77 14.3 17.44 14.3 16.9V10.7Z"
        fill={`url(#${gradId})`}
      />
      {/* Verified signal terminal node */}
      <circle cx="26" cy="26" r="2.3" fill={`url(#${gradId})`} />
    </svg>
  );
};
