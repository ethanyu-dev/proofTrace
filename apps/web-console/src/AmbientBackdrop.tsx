import React, { useEffect, useRef } from 'react';

interface AmbientBackdropProps {
  variant?: 'console' | 'login';
}

interface ProjectedPoint {
  x: number;
  y: number;
  depth: number;
  visible: boolean;
}

interface TracePulse {
  isRow: boolean;
  index: number;
  t: number;
  speed: number;
}

const ICOSA_PHI = (1 + Math.sqrt(5)) / 2;
const ICOSA_VERTS: Array<[number, number, number]> = [
  [-1, ICOSA_PHI, 0],
  [1, ICOSA_PHI, 0],
  [-1, -ICOSA_PHI, 0],
  [1, -ICOSA_PHI, 0],
  [0, -1, ICOSA_PHI],
  [0, 1, ICOSA_PHI],
  [0, -1, -ICOSA_PHI],
  [0, 1, -ICOSA_PHI],
  [ICOSA_PHI, 0, -1],
  [ICOSA_PHI, 0, 1],
  [-ICOSA_PHI, 0, -1],
  [-ICOSA_PHI, 0, 1],
].map(([x, y, z]) => {
  const len = Math.hypot(x, y, z);
  return [x / len, y / len, z / len];
});

const ICOSA_EDGES: Array<[number, number]> = (() => {
  const edges: Array<[number, number]> = [];
  for (let i = 0; i < ICOSA_VERTS.length; i++) {
    for (let j = i + 1; j < ICOSA_VERTS.length; j++) {
      const a = ICOSA_VERTS[i];
      const b = ICOSA_VERTS[j];
      const dist = Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
      if (dist < 1.15) edges.push([i, j]);
    }
  }
  return edges;
})();

function isDarkTheme(): boolean {
  if (typeof document === 'undefined') return true;
  const t = document.documentElement.dataset.theme;
  if (t === 'light') return false;
  if (t === 'dark') return true;
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-color-scheme: dark)').matches
  );
}

export const AmbientBackdrop: React.FC<AmbientBackdropProps> = ({ variant = 'console' }) => {
  const canvasRef = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || (typeof navigator !== 'undefined' && /jsdom/i.test(navigator.userAgent))) {
      return;
    }

    let ctx: CanvasRenderingContext2D | null = null;
    try {
      ctx = canvas.getContext('2d');
    } catch {
      ctx = null;
    }
    if (!ctx) return;

    const context = ctx;
    const reducedMotion =
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches;

    let width = 0;
    let height = 0;
    let dpr = 1;
    let dark = isDarkTheme();
    let rafId = 0;
    let lastTs = performance.now();
    let elapsed = variant === 'login' ? 1.4 : 0.8;

    // Subtle pointer parallax (heavily damped)
    let targetMouseX = 0;
    let targetMouseY = 0;
    let mouseX = 0;
    let mouseY = 0;

    const cols = variant === 'login' ? 34 : 30;
    const rows = variant === 'login' ? 22 : 20;

    const pulses: TracePulse[] = Array.from({ length: variant === 'login' ? 6 : 4 }, (_, i) => ({
      isRow: i % 2 === 0,
      index: (i * 5 + 3) % (i % 2 === 0 ? rows : cols),
      t: (i * 0.23) % 1,
      speed: 0.08 + (i % 3) * 0.025,
    }));

    const resize = () => {
      dpr = Math.min(window.devicePixelRatio || 1, 2);
      width = window.innerWidth;
      height = window.innerHeight;
      canvas.width = Math.max(1, Math.floor(width * dpr));
      canvas.height = Math.max(1, Math.floor(height * dpr));
      context.setTransform(dpr, 0, 0, dpr, 0, 0);
    };

    resize();

    const onPointerMove = (e: PointerEvent) => {
      if (width <= 0 || height <= 0) return;
      targetMouseX = (e.clientX / width - 0.5) * 2;
      targetMouseY = (e.clientY / height - 0.5) * 2;
    };

    // Watch theme toggles immediately without re-mounting the canvas
    const themeObserver = new MutationObserver(() => {
      dark = isDarkTheme();
      if (reducedMotion) renderFrame(elapsed);
    });
    themeObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-theme'],
    });

    const projectGridPoint = (
      gx: number,
      gy: number,
      gz: number,
      focal: number,
      camX: number,
      camY: number,
      camZ: number,
      cosPitch: number,
      sinPitch: number,
      cosYaw: number,
      sinYaw: number,
      originX: number,
      originY: number
    ): ProjectedPoint => {
      const dx = gx - camX;
      const dy = gy - camY;
      const dz = gz - camZ;

      // Rotate Y (yaw)
      const rx = dx * cosYaw + dz * sinYaw;
      const rz0 = -dx * sinYaw + dz * cosYaw;

      // Rotate X (pitch)
      const ry = dy * cosPitch - rz0 * sinPitch;
      const rz = dy * sinPitch + rz0 * cosPitch;

      if (rz <= 1.2) {
        return { x: 0, y: 0, depth: 0, visible: false };
      }

      const scale = focal / rz;
      const depth = Math.max(0, Math.min(1, 1 - (rz - 3) / 34));
      return {
        x: originX + rx * scale,
        y: originY - ry * scale,
        depth,
        visible: true,
      };
    };

    const drawWireframeSurface = (time: number) => {
      const isLogin = variant === 'login';
      const focal = Math.min(width, height) * (isLogin ? 0.92 : 0.88);
      const camX = mouseX * (isLogin ? 1.15 : 0.65);
      const camY = (isLogin ? 5.2 : 5.8) - mouseY * 0.45;
      const camZ = -10.5;

      const pitch = (isLogin ? -0.27 : -0.3) + mouseY * 0.018;
      const yaw = mouseX * (isLogin ? 0.045 : 0.025);
      const cosPitch = Math.cos(pitch);
      const sinPitch = Math.sin(pitch);
      const cosYaw = Math.cos(yaw);
      const sinYaw = Math.sin(yaw);

      const originX = width * 0.5;
      const originY = height * (isLogin ? 0.54 : 0.58);

      const grid: ProjectedPoint[][] = new Array(rows);
      const halfCols = (cols - 1) / 2;
      const spacingX = 1.65;
      const spacingZ = 1.45;

      for (let r = 0; r < rows; r++) {
        const rowPts: ProjectedPoint[] = new Array(cols);
        const gz = r * spacingZ;
        for (let c = 0; c < cols; c++) {
          const gx = (c - halfCols) * spacingX;
          const wave1 = Math.sin(gx * 0.24 + time * 0.58) * Math.cos(gz * 0.21 - time * 0.42);
          const wave2 = Math.sin((gx - gz) * 0.16 + time * 0.34) * 0.55;
          const gy = (wave1 + wave2) * (isLogin ? 1.12 : 0.88) - 1.2;

          rowPts[c] = projectGridPoint(
            gx,
            gy,
            gz,
            focal,
            camX,
            camY,
            camZ,
            cosPitch,
            sinPitch,
            cosYaw,
            sinYaw,
            originX,
            originY
          );
        }
        grid[r] = rowPts;
      }

      // Base line colors tuned for sRGB perceptual contrast on dark (#000) & light (#fafafa)
      const baseAlpha = isLogin
        ? dark
          ? 0.3
          : 0.13
        : dark
          ? 0.22
          : 0.085;

      const strokeRgb = dark ? '196, 220, 255' : '32, 62, 118';
      const accentRgb = dark ? '96, 178, 255' : '0, 112, 243';

      context.lineWidth = dark ? 1.05 : 1;

      // Draw latitude wireframe lines (rows)
      for (let r = 0; r < rows; r++) {
        const rowPts = grid[r];
        const rowNorm = r / (rows - 1);
        // Smooth fade at nearest & farthest edges
        const edgeFade = Math.sin(rowNorm * Math.PI);
        const alpha = baseAlpha * (0.28 + 0.72 * edgeFade);
        if (alpha < 0.008) continue;

        context.beginPath();
        let started = false;
        for (let c = 0; c < cols; c++) {
          const pt = rowPts[c];
          if (!pt.visible) {
            started = false;
            continue;
          }
          if (!started) {
            context.moveTo(pt.x, pt.y);
            started = true;
          } else {
            context.lineTo(pt.x, pt.y);
          }
        }
        context.strokeStyle = `rgba(${strokeRgb}, ${alpha.toFixed(4)})`;
        context.stroke();
      }

      // Draw longitude wireframe lines (columns)
      for (let c = 0; c < cols; c++) {
        const colNorm = c / (cols - 1);
        const sideFade = Math.sin(colNorm * Math.PI);
        const alpha = baseAlpha * 0.82 * (0.2 + 0.8 * sideFade);
        if (alpha < 0.008) continue;

        context.beginPath();
        let started = false;
        for (let r = 0; r < rows; r++) {
          const pt = grid[r][c];
          if (!pt.visible) {
            started = false;
            continue;
          }
          if (!started) {
            context.moveTo(pt.x, pt.y);
            started = true;
          } else {
            context.lineTo(pt.x, pt.y);
          }
        }
        context.strokeStyle = `rgba(${strokeRgb}, ${alpha.toFixed(4)})`;
        context.stroke();
      }

      // Subtle animated telemetry trace pulses gliding along wireframe lines
      for (const pulse of pulses) {
        const maxIdx = pulse.isRow ? cols - 1 : rows - 1;
        const pos = pulse.t * maxIdx;
        const idx0 = Math.floor(pos);
        const idx1 = Math.min(maxIdx, idx0 + 1);
        const frac = pos - idx0;

        const p0 = pulse.isRow ? grid[pulse.index]?.[idx0] : grid[idx0]?.[pulse.index];
        const p1 = pulse.isRow ? grid[pulse.index]?.[idx1] : grid[idx1]?.[pulse.index];
        if (!p0?.visible || !p1?.visible) continue;

        const px = p0.x + (p1.x - p0.x) * frac;
        const py = p0.y + (p1.y - p0.y) * frac;
        const fade = Math.sin(pulse.t * Math.PI) * (0.45 + 0.55 * p0.depth);
        const pulseAlpha = fade * (isLogin ? (dark ? 0.9 : 0.48) : dark ? 0.78 : 0.34);

        // Short trailing highlight segment
        const prevIdx = Math.max(0, idx0 - 1);
        const pPrev = pulse.isRow ? grid[pulse.index]?.[prevIdx] : grid[prevIdx]?.[pulse.index];
        if (pPrev?.visible) {
          const grad = context.createLinearGradient(pPrev.x, pPrev.y, px, py);
          grad.addColorStop(0, `rgba(${accentRgb}, 0)`);
          grad.addColorStop(1, `rgba(${accentRgb}, ${(pulseAlpha * 0.85).toFixed(4)})`);
          context.beginPath();
          context.moveTo(pPrev.x, pPrev.y);
          context.lineTo(px, py);
          context.strokeStyle = grad;
          context.lineWidth = dark ? 1.7 : 1.4;
          context.stroke();
        }

        if (dark) {
          context.beginPath();
          context.arc(px, py, isLogin ? 5.5 : 4.5, 0, Math.PI * 2);
          context.fillStyle = `rgba(${accentRgb}, ${(pulseAlpha * 0.22).toFixed(4)})`;
          context.fill();
        }

        context.beginPath();
        context.arc(px, py, isLogin ? 2.4 : 2, 0, Math.PI * 2);
        context.fillStyle = `rgba(${accentRgb}, ${pulseAlpha.toFixed(4)})`;
        context.fill();
      }
      context.lineWidth = 1;
    };

    const drawFloatingPolyhedron = (
      time: number,
      cx: number,
      cy: number,
      radius: number,
      alphaScale: number,
      phase: number
    ) => {
      const rotY = time * 0.22 + phase + mouseX * 0.22;
      const rotX = time * 0.14 + phase * 0.7 - mouseY * 0.18;
      const cosY = Math.cos(rotY);
      const sinY = Math.sin(rotY);
      const cosX = Math.cos(rotX);
      const sinX = Math.sin(rotX);

      const projected = ICOSA_VERTS.map(([x, y, z]) => {
        const x1 = x * cosY + z * sinY;
        const z1 = -x * sinY + z * cosY;
        const y2 = y * cosX - z1 * sinX;
        const z2 = y * sinX + z1 * cosX;
        const persp = 3.2 / (3.2 + z2 * 0.85);
        return {
          x: cx + x1 * radius * persp,
          y: cy + y2 * radius * persp,
          z: z2,
        };
      });

      const strokeRgb = dark ? '190, 218, 255' : '24, 60, 128';
      const accentRgb = dark ? '96, 178, 255' : '0, 112, 243';

      for (const [i, j] of ICOSA_EDGES) {
        const a = projected[i];
        const b = projected[j];
        const depthNorm = ((a.z + b.z) * 0.5 + 1.2) / 2.4; // 0 (front) .. 1 (back)
        const alpha = alphaScale * (0.4 + 0.6 * (1 - depthNorm));
        context.beginPath();
        context.moveTo(a.x, a.y);
        context.lineTo(b.x, b.y);
        context.strokeStyle = `rgba(${strokeRgb}, ${alpha.toFixed(4)})`;
        context.lineWidth = dark ? 1.1 : 1;
        context.stroke();
      }

      for (const p of projected) {
        const frontness = Math.max(0, Math.min(1, (1 - p.z) * 0.5));
        context.beginPath();
        context.arc(p.x, p.y, 1.6 + frontness * 0.9, 0, Math.PI * 2);
        context.fillStyle = `rgba(${accentRgb}, ${(alphaScale * (0.85 + frontness * 1.1)).toFixed(4)})`;
        context.fill();
      }
    };

    const renderFrame = (time: number) => {
      context.clearRect(0, 0, width, height);
      drawWireframeSurface(time);

      if (variant === 'login') {
        const r = Math.min(width, height) * 0.24;
        if (width >= 760) {
          drawFloatingPolyhedron(time, width * 0.16, height * 0.34, r * 0.85, dark ? 0.34 : 0.14, 0.2);
          drawFloatingPolyhedron(time, width * 0.84, height * 0.62, r * 0.95, dark ? 0.3 : 0.12, 2.1);
        } else {
          drawFloatingPolyhedron(time, width * 0.82, height * 0.22, r * 0.75, dark ? 0.28 : 0.11, 0.6);
        }
      } else if (width >= 960) {
        // Subtle geometric wireframe accent tucked into the upper-right margin on desktop console
        const r = Math.min(width, height) * 0.18;
        drawFloatingPolyhedron(time, width * 0.91, height * 0.26, r, dark ? 0.24 : 0.085, 0.8);
      }
    };

    if (reducedMotion) {
      renderFrame(elapsed);
      window.addEventListener('resize', resize);
      window.addEventListener('pointermove', onPointerMove, { passive: true });
      return () => {
        window.cancelAnimationFrame(rafId);
        window.removeEventListener('resize', resize);
        window.removeEventListener('pointermove', onPointerMove);
        themeObserver.disconnect();
      };
    }

    const targetFrameIntervalMs = variant === 'login' ? 16 : 50; // ~20fps on dense console views to save GPU/battery
    let lastDrawAt = 0;

    const loop = (now: number) => {
      if (document.hidden) {
        rafId = 0;
        return;
      }
      const dt = Math.min(0.05, Math.max(0, (now - lastTs) / 1000));
      lastTs = now;

      elapsed += dt;
      mouseX += (targetMouseX - mouseX) * Math.min(1, dt * 4);
      mouseY += (targetMouseY - mouseY) * Math.min(1, dt * 4);

      for (const pulse of pulses) {
        pulse.t += pulse.speed * dt;
        if (pulse.t >= 1) {
          pulse.t = 0;
          pulse.index = (pulse.index + 3) % (pulse.isRow ? rows : cols);
        }
      }

      if (now - lastDrawAt >= targetFrameIntervalMs) {
        lastDrawAt = now;
        renderFrame(elapsed);
      }

      rafId = window.requestAnimationFrame(loop);
    };

    const onVisibilityChange = () => {
      if (!document.hidden && rafId === 0) {
        lastTs = performance.now();
        rafId = window.requestAnimationFrame(loop);
      }
    };

    document.addEventListener('visibilitychange', onVisibilityChange);
    if (!document.hidden) {
      rafId = window.requestAnimationFrame(loop);
    }

    window.addEventListener('resize', resize);
    window.addEventListener('pointermove', onPointerMove, { passive: true });

    return () => {
      window.cancelAnimationFrame(rafId);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      window.removeEventListener('resize', resize);
      window.removeEventListener('pointermove', onPointerMove);
      themeObserver.disconnect();
    };
  }, [variant]);

  return (
    <div
      className={`v-ambient-backdrop v-ambient-backdrop-${variant}`}
      aria-hidden="true"
      data-testid="ambient-backdrop"
    >
      <canvas ref={canvasRef} className="v-ambient-canvas" />
    </div>
  );
};
