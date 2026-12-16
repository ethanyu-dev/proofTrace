import { record } from 'rrweb';
import type { ReplayMode } from '@behavior-infra/protocol';
import { compressGzipAsync } from '../transport.js';
import type { ReplayPluginConfig, TrackerKernel, TrackerPlugin } from '../types.js';

export interface RrwebEvent {
  type: number;
  data: unknown;
  timestamp: number;
  delay?: number;
}

interface SealedChunk {
  chunkIndex: number;
  startClientTs: number;
  endClientTs: number;
  hasFullSnapshot: boolean;
  eventsCount: number;
  events: RrwebEvent[];
}

export type RrwebRecordFn = (options: {
  emit: (event: RrwebEvent, isCheckout?: boolean) => void;
  checkoutEveryNms?: number;
  maskAllInputs?: boolean;
  blockClass?: string;
  maskTextClass?: string;
  ignoreClass?: string;
}) => (() => void) | undefined;

function hashSessionToUnit(sessionId: string): number {
  let h = 2166136261;
  for (let i = 0; i < sessionId.length; i++) {
    h ^= sessionId.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0) / 0xffffffff;
}

/**
 * Visual Session Replay Plugin powered by rrweb.
 * Supports:
 * - 'always': continuous compressed chunk streaming
 * - 'sample': deterministic hash sampling per session_id
 * - 'on_error' (Buffer-until-Trigger): 60s rolling ring buffer in memory preserving a FullSnapshot anchor,
 *   retroactively uploading the prior 60s + next 30s when an error, API failure, or trigger custom event occurs!
 */
export class ReplayPlugin implements TrackerPlugin {
  readonly name = 'replay';
  private kernel!: TrackerKernel;
  private mode: ReplayMode;
  private readonly sampleRate: number;
  private readonly chunkIntervalMs: number;
  private readonly checkoutEveryNms: number;
  private readonly bufferWindowMs: number;
  private readonly postTriggerMs: number;
  private readonly triggerEvents: Set<string>;
  private readonly maskAllInputs: boolean;
  private readonly blockClass: string;
  private readonly maskTextClass: string;
  private readonly ignoreClass: string;
  private readonly recorderFn: RrwebRecordFn;

  private stopRecording: (() => void) | null = null;
  private flushTimer: ReturnType<typeof setInterval> | null = null;
  private unsubEventBus: (() => void) | null = null;

  private currentEvents: RrwebEvent[] = [];
  private currentHasFullSnapshot = false;
  private ringBuffer: SealedChunk[] = [];
  private chunkIndex = 0;
  private uploadedChunks = 0;
  private isUploadingActive = false;
  private triggerActiveUntilTs = 0;
  private triggered = false;
  private lastMetaEvent: RrwebEvent | null = null;

  constructor(config: ReplayPluginConfig = {}, recorderFn?: RrwebRecordFn) {
    this.mode = config.mode ?? 'on_error';
    this.sampleRate = config.sampleRate ?? 0.2;
    this.chunkIntervalMs = config.chunkIntervalMs ?? 8_000;
    this.checkoutEveryNms = config.checkoutEveryNms ?? 60_000;
    this.bufferWindowMs = config.bufferWindowMs ?? 60_000;
    this.postTriggerMs = config.postTriggerMs ?? 30_000;
    this.triggerEvents = new Set(config.triggerEvents ?? []);
    this.maskAllInputs = config.maskAllInputs ?? true;
    this.blockClass = config.blockClass ?? 'rr-block';
    this.maskTextClass = config.maskTextClass ?? 'rr-mask';
    this.ignoreClass = config.ignoreClass ?? 'rr-ignore';
    this.recorderFn =
      recorderFn ??
      ((opts) =>
        record({
          emit: opts.emit,
          checkoutEveryNms: opts.checkoutEveryNms,
          maskAllInputs: opts.maskAllInputs,
          blockClass: opts.blockClass,
          maskTextClass: opts.maskTextClass,
          ignoreClass: opts.ignoreClass,
          recordCanvas: false,
          sampling: {
            mousemove: 50,
            mouseInteraction: true,
            scroll: 150,
            input: 'last',
          },
        }));
  }

  setup(kernel: TrackerKernel): void {
    this.kernel = kernel;
    this.startMode();
  }

  setMode(newMode: ReplayMode): void {
    this.teardown();
    this.mode = newMode;
    this.ringBuffer = [];
    this.currentEvents = [];
    this.currentHasFullSnapshot = false;
    this.triggered = false;
    this.triggerActiveUntilTs = 0;
    this.startMode();
  }

  private startMode(): void {
    if (this.mode === 'off') {
      this.isUploadingActive = false;
      this.publishStatus();
      return;
    }

    if (this.mode === 'sample') {
      const sampled = hashSessionToUnit(this.kernel.getSessionId()) <= this.sampleRate;
      if (!sampled) {
        this.isUploadingActive = false;
        this.publishStatus();
        return;
      }
      this.isUploadingActive = true;
    } else if (this.mode === 'always') {
      this.isUploadingActive = true;
    } else if (this.mode === 'on_error') {
      this.isUploadingActive = false;
      this.unsubEventBus = this.kernel.onEvent((ev) => {
        const shouldTrigger =
          ev.event_type === '$error' ||
          (ev.event_type === '$network' && (ev.http_status === 0 || (ev.http_status ?? 0) >= 400)) ||
          (ev.event_type === 'custom' && this.triggerEvents.has(ev.event_name));
        if (shouldTrigger) {
          void this.triggerRetroactiveFlush();
        }
      });
    }

    try {
      const checkoutMs =
        this.mode === 'on_error'
          ? Math.min(this.checkoutEveryNms, Math.max(15_000, Math.floor(this.bufferWindowMs / 2)))
          : this.checkoutEveryNms;

      const stop = this.recorderFn({
        emit: (event, isCheckout) => this.handleRrwebEvent(event, Boolean(isCheckout)),
        checkoutEveryNms: checkoutMs,
        maskAllInputs: this.maskAllInputs,
        blockClass: this.blockClass,
        maskTextClass: this.maskTextClass,
        ignoreClass: this.ignoreClass,
      });
      this.stopRecording = stop ?? null;
    } catch (err) {
      this.kernel.emitDebug('rrweb failed to initialize', err);
      this.publishStatus();
      return;
    }

    this.flushTimer = setInterval(() => {
      void this.sealAndProcessCurrentChunk();
    }, this.chunkIntervalMs);

    this.publishStatus();
  }

  private handleRrwebEvent(event: RrwebEvent, isCheckout: boolean): void {
    // EventType.Meta = 4, EventType.FullSnapshot = 2
    if (event.type === 4) {
      this.lastMetaEvent = event;
    }

    // When rrweb takes a periodic checkout snapshot, seal previous incremental chunk cleanly
    // so the new chunk starts cleanly with Meta + FullSnapshot (keyframe anchor!)
    if (isCheckout && this.currentEvents.length > 0 && event.type === 4) {
      void this.sealAndProcessCurrentChunk();
    }

    if (event.type === 2) {
      // Ensure every keyframe chunk begins with a Meta event so rrweb-player knows viewport size
      if (this.currentEvents.length === 0 && this.lastMetaEvent) {
        this.currentEvents.push({ ...this.lastMetaEvent, timestamp: event.timestamp });
      }
      this.currentHasFullSnapshot = true;
    }

    this.currentEvents.push(event);
    this.publishStatus();
  }

  /**
   * Triggered in `on_error` mode: flushes the rolling 60s historical ring buffer
   * and activates continuous uploading for the next `postTriggerMs` (default 30s).
   */
  async triggerRetroactiveFlush(): Promise<void> {
    this.triggered = true;
    this.triggerActiveUntilTs = Date.now() + this.postTriggerMs;
    this.isUploadingActive = true;
    this.publishStatus();

    // Flush historical ring buffer first in chronological order
    const historical = this.ringBuffer.splice(0, this.ringBuffer.length);
    for (const chunk of historical) {
      await this.uploadChunk(chunk);
    }

    // Also flush current in-progress buffer immediately so the triggering moment is captured
    await this.sealAndProcessCurrentChunk();
  }

  private async sealAndProcessCurrentChunk(): Promise<void> {
    if (this.currentEvents.length === 0) return;

    const events = this.currentEvents;
    const hasFullSnapshot = this.currentHasFullSnapshot;
    this.currentEvents = [];
    this.currentHasFullSnapshot = false;

    const chunk: SealedChunk = {
      chunkIndex: this.chunkIndex++,
      startClientTs: events[0].timestamp,
      endClientTs: events[events.length - 1].timestamp,
      hasFullSnapshot,
      eventsCount: events.length,
      events,
    };

    if (this.mode === 'on_error' && this.isUploadingActive && Date.now() > this.triggerActiveUntilTs) {
      // Post-trigger recording window expired; return to rolling ring buffer mode
      this.isUploadingActive = false;
      this.triggered = false;
    }

    if (this.isUploadingActive) {
      await this.uploadChunk(chunk);
    } else if (this.mode === 'on_error') {
      this.ringBuffer.push(chunk);
      this.pruneRingBuffer(Date.now());
    }
    this.publishStatus();
  }

  private pruneRingBuffer(now: number): void {
    const cutoff = now - this.bufferWindowMs;
    // Drop old chunks ONLY when a newer keyframe (hasFullSnapshot) exists after them,
    // guaranteeing the head of the ring buffer is always playable by rrweb-player!
    while (this.ringBuffer.length > 1) {
      const oldest = this.ringBuffer[0];
      if (oldest.endClientTs >= cutoff) break;

      const nextKeyframeIdx = this.ringBuffer.findIndex((c, idx) => idx > 0 && c.hasFullSnapshot);
      if (nextKeyframeIdx > 0) {
        this.ringBuffer.splice(0, nextKeyframeIdx);
      } else {
        break;
      }
    }
  }

  private async uploadChunk(chunk: SealedChunk): Promise<void> {
    const json = JSON.stringify(chunk.events);
    const gzipBytes = await compressGzipAsync(json);
    const ok = await this.kernel.sendReplayChunk(
      {
        chunkIndex: chunk.chunkIndex,
        startClientTs: chunk.startClientTs,
        endClientTs: chunk.endClientTs,
        hasFullSnapshot: chunk.hasFullSnapshot,
        eventsCount: chunk.eventsCount,
      },
      gzipBytes
    );
    if (ok) {
      this.uploadedChunks++;
      this.publishStatus();
    }
  }

  async onFlush(): Promise<void> {
    if (this.isUploadingActive) {
      await this.sealAndProcessCurrentChunk();
    }
  }

  onReset(): void {
    this.chunkIndex = 0;
    this.uploadedChunks = 0;
    this.ringBuffer = [];
    this.currentEvents = [];
    this.currentHasFullSnapshot = false;
    this.triggered = false;
    this.triggerActiveUntilTs = 0;
    // Restart rrweb so the new session immediately gets a fresh FullSnapshot (chunk 0)
    const currentMode = this.mode;
    this.setMode(currentMode);
  }

  private publishStatus(): void {
    this.kernel?.setReplayStatus({
      mode: this.mode,
      active: Boolean(this.stopRecording),
      triggered: this.triggered || this.isUploadingActive,
      bufferedChunks: this.ringBuffer.length + (this.currentEvents.length > 0 ? 1 : 0),
      uploadedChunks: this.uploadedChunks,
    });
  }

  teardown(): void {
    if (this.flushTimer) {
      clearInterval(this.flushTimer);
      this.flushTimer = null;
    }
    if (this.unsubEventBus) {
      this.unsubEventBus();
      this.unsubEventBus = null;
    }
    if (this.stopRecording) {
      try {
        this.stopRecording();
      } catch {
        // Ignore teardown errors
      }
      this.stopRecording = null;
    }
  }
}
