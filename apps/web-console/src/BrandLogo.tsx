import React from 'react';

interface BrandLogoProps {
  size?: number;
}

/**
 * PulseTrack adaptive geometric logo mark.
 * Automatically responds to `[data-theme="dark"]` and `[data-theme="light"]` via Geist CSS tokens.
 */
export const BrandLogo: React.FC<BrandLogoProps> = ({ size = 24 }) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 32 32"
    fill="none"
    role="img"
    aria-label="PulseTrack"
  >
    <path
      d="M25 11.2V9.5C25 7.01472 22.9853 5 20.5 5H9.5C7.01472 5 5 7.01472 5 9.5V22.5C5 24.9853 7.01472 27 9.5 27H20.5C22.9853 27 25 24.9853 25 22.5V20.8"
      stroke="var(--ds-gray-1000)"
      strokeWidth="2.15"
      strokeLinecap="round"
      strokeLinejoin="round"
    />
    <path
      d="M8.5 16H11.8L14.2 10.6L17.4 21.4L19.8 16H22.2"
      stroke="var(--ds-gray-1000)"
      strokeWidth="2.15"
      strokeLinecap="round"
      strokeLinejoin="round"
    />
    <circle cx="25.6" cy="16" r="2.4" fill="var(--ds-brand-accent)" />
  </svg>
);
