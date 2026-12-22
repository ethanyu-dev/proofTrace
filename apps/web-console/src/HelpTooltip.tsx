import React, { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { CircleQuestionMark } from 'lucide-react';

export interface HelpTooltipThreshold {
  label: string;
  tone: 'good' | 'warn' | 'poor';
}

export interface HelpTooltipProps {
  /** Short column or metric label used for accessible trigger naming */
  label: string;
  /** Chinese heading shown at the top of the tooltip */
  title: string;
  /** Chinese explanation shown in the tooltip body */
  description: string;
  /** Optional rating threshold breakdown rendered in the tooltip footer */
  thresholds?: readonly HelpTooltipThreshold[];
  /** Optional test identifier suffix */
  testId?: string;
}

interface TooltipPosition {
  top: number;
  left: number;
  arrowLeft: number;
  placement: 'top' | 'bottom';
  ready: boolean;
}

const VIEWPORT_PADDING = 12;
const TOOLTIP_GAP = 8;

const INITIAL_POSITION: TooltipPosition = {
  top: 0,
  left: 0,
  arrowLeft: 16,
  placement: 'top',
  ready: false,
};

export const HelpTooltip: React.FC<HelpTooltipProps> = ({
  label,
  title,
  description,
  thresholds,
  testId,
}) => {
  const tooltipId = useId();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const tooltipRef = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<TooltipPosition>(INITIAL_POSITION);

  const handleOpen = useCallback(() => {
    setPos(INITIAL_POSITION);
    setOpen(true);
  }, []);

  const handleClose = useCallback(() => {
    setOpen(false);
  }, []);

  useLayoutEffect(() => {
    if (!open) return;
    const triggerEl = triggerRef.current;
    const tooltipEl = tooltipRef.current;
    if (!triggerEl || !tooltipEl) return;

    const triggerRect = triggerEl.getBoundingClientRect();
    const tooltipRect = tooltipEl.getBoundingClientRect();
    const viewportWidth = window.innerWidth || document.documentElement.clientWidth || 1024;

    const preferredTop = triggerRect.top - TOOLTIP_GAP - tooltipRect.height;
    const placement: 'top' | 'bottom' = preferredTop >= VIEWPORT_PADDING ? 'top' : 'bottom';
    const top = placement === 'top' ? preferredTop : triggerRect.bottom + TOOLTIP_GAP;

    const triggerCenterX = triggerRect.left + triggerRect.width / 2;
    const maxLeft = Math.max(VIEWPORT_PADDING, viewportWidth - tooltipRect.width - VIEWPORT_PADDING);
    const left = Math.min(Math.max(triggerCenterX - tooltipRect.width / 2, VIEWPORT_PADDING), maxLeft);
    const arrowLeft = Math.min(
      Math.max(triggerCenterX - left, 14),
      Math.max(14, tooltipRect.width - 14)
    );

    setPos({ top, left, arrowLeft, placement, ready: true });
  }, [open, title, description, thresholds]);

  useEffect(() => {
    if (!open) return;
    const closeOnViewportChange = () => setOpen(false);
    window.addEventListener('scroll', closeOnViewportChange, { capture: true, passive: true });
    window.addEventListener('resize', closeOnViewportChange, { passive: true });
    return () => {
      window.removeEventListener('scroll', closeOnViewportChange, { capture: true });
      window.removeEventListener('resize', closeOnViewportChange);
    };
  }, [open]);

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className="v-help-trigger"
        aria-label={`查看 ${label} 指标说明`}
        aria-describedby={open ? tooltipId : undefined}
        data-testid={testId ? `${testId}-trigger` : undefined}
        onMouseEnter={handleOpen}
        onMouseLeave={handleClose}
        onFocus={handleOpen}
        onBlur={handleClose}
        onKeyDown={(e) => {
          if (e.key === 'Escape') {
            handleClose();
          }
        }}
      >
        <CircleQuestionMark size={13} strokeWidth={1.9} aria-hidden="true" />
      </button>

      {open &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            ref={tooltipRef}
            id={tooltipId}
            role="tooltip"
            className="v-help-tooltip"
            data-placement={pos.placement}
            data-testid={testId ? `${testId}-tooltip` : undefined}
            style={{
              top: pos.top,
              left: pos.left,
              visibility: pos.ready ? 'visible' : 'hidden',
            }}
          >
            <div className="v-help-tooltip-title">{title}</div>
            <div className="v-help-tooltip-desc">{description}</div>
            {thresholds && thresholds.length > 0 && (
              <div className="v-help-tooltip-thresholds geist-mono">
                {thresholds.map((item) => (
                  <span key={item.label} className="v-help-tooltip-threshold">
                    <span
                      className={`g-dot ${
                        item.tone === 'good'
                          ? 'g-dot-green'
                          : item.tone === 'warn'
                            ? 'g-dot-amber'
                            : 'g-dot-red'
                      }`}
                      aria-hidden="true"
                    />
                    <span>{item.label}</span>
                  </span>
                ))}
              </div>
            )}
            <span
              className="v-help-tooltip-arrow"
              style={{ left: pos.arrowLeft }}
              aria-hidden="true"
            />
          </div>,
          document.body
        )}
    </>
  );
};
