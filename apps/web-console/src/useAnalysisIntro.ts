import { useMemo, useState } from 'react';

export type FunnelStep = 1 | 2;
export type IntroStep = FunnelStep | 3;

export interface IntroNavigation {
  onNavigate: (step: IntroStep) => void;
  onDismiss: () => void;
}

export function useAnalysisIntro(userId?: string) {
  const key = 'prooftrace:analysis-intro:v1:' + (userId ? 'user:' + userId : 'local');
  const initial = useMemo(() => {
    let active = true;
    try {
      active = localStorage.getItem(key) !== 'done';
    } catch {
      // The tour still works within this page when storage is disabled.
    }
    return { key, active, step: 1 as FunnelStep };
  }, [key]);
  const [state, setState] = useState(initial);
  const current = state.key === key ? state : initial;
  return {
    ...current,
    start: () => setState({ key, active: true, step: 1 }),
    setStep(step: FunnelStep) {
      if (current.active) setState({ ...current, step });
    },
    dismiss() {
      setState({ ...current, active: false });
      try {
        localStorage.setItem(key, 'done');
      } catch {
        // Keep the in-memory dismissal.
      }
    },
  };
}
