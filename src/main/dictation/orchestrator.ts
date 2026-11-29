import { BrowserWindow, type WebContents } from 'electron';
import type { AudioBridge, ChunkPayload } from '@main/audio/bridge';
import type { AudioChunk } from '@shared/types';
import type { OverlayWindow } from '@main/overlay/window';
import { audioDuck } from '@main/audio/duck';
import { RealtimeClient } from '@main/realtime/client';
import { localSttServer } from '@main/stt/server';
import { transcribeWithLocalStt } from '@main/stt/client';
import { pasteText } from '@main/inject/typer';
import { typeTextDirect, isAsciiTypeable } from '@main/inject/typeText';
import { streamingTyper } from '@main/inject/streamingTyper';
import { secureStore } from '@main/store/secure';
import { settingsStore } from '@main/store/settings';
import { setStatus } from '@main/tray';
import { historyStore } from '@main/store/history';
import { postProcessorPipeline } from '@main/postprocess/pipeline';
import { getActiveWindow } from '@main/context/activeWindow';
import { debug } from '@main/debug';
import { preconnectOpenAI } from '@main/net/openaiHttp';
import { armCancelKey, disarmCancelKey } from '@main/hotkey/cancelKey';
import { isSilenceHallucination } from '@main/postprocess/hallucination';
import { sleep } from '@main/util/sleep';
import { broadcastToUiWindows } from '@main/broadcast';
import { IPC, type DictationStatus } from '@shared/types';
import type { Settings } from '@shared/types';
import { t } from '@shared/i18n';
import {
  emptyUserDictionary,
  type UserDictionaryReader
} from '@main/dictionary/userDictionary';
import type { TranscriptLogSink } from '@main/dictionary/transcriptLog';
import {
  CHUNK_MS,
  finalTimeoutMs,
  MIN_AUDIO_MS,
  SPEECH_RMS_THRESHOLD
} from '@shared/constants';

const MIN_CHUNKS = Math.ceil(MIN_AUDIO_MS / CHUNK_MS);
// Local mode buffers the whole take in memory before POSTing it. The Python
// server rejects bodies over 32 MB (~16 min at 24 kHz PCM16); cap the buffer
// well below that so a stuck hotkey can never grow it without bound.
const LOCAL_MAX_PCM_BYTES = 24_000 * 2 * 300; // 5 minutes of 24 kHz PCM16
const RECENT_AUDIO_ERROR_WINDOW_MS = 3_000;
// The OpenAI Realtime server hard-kills sessions at 60 minutes ("Your
// session hit the maximum duration of 60 minutes." — 22 occurrences in the
// field log). Refresh the connection while idle once it ages past this,
// so the cap can never land mid-dictation or spam error reconnects.
const SESSION_REFRESH_AGE_MS = 50 * 60_000;
const MAINTENANCE_INTERVAL_MS = 60_000;

type ChunkLike = ChunkPayload | AudioChunk;

/**
 * Owns the persistent OpenAI Realtime connection, runs one-at-a-time
 * dictation cycles, and coordinates auxiliary feedback (overlay, beep,
 * system-volume duck) and post-processing.
 */
export class DictationOrchestrator {
  private client: RealtimeClient | null = null;
  private connectPromise: Promise<RealtimeClient> | null = null;
  // Set by dispose(). _doConnect re-checks it after `await client.connect()`
  // so a client whose connect was still in flight when the orchestrator was
  // torn down is closed once the connect settles, instead of leaking a live
  // WS that nothing references (orphan-window fix).
  private disposed = false;
  private inFlight = false;
  private forwardingStarted = false;
  private stopPromise: Promise<void> | null = null;
  private pendingDictionaryRefresh = false;
  private partial = '';
  private startCount = 0;
  private pendingFinal: ((text: string) => void) | null = null;
  private pendingFinalTimer: NodeJS.Timeout | null = null;
  private cancelRequested = false;
  // Number of back-to-back takes that captured no real audio. Drives the
  // escalation from a one-off "no audio detected" hint to actionable mic
  // guidance (another app holding the device, wrong input). Reset on any
  // take that actually commits.
  private consecutiveSilentTakes = 0;
  private duckedThisCycle = false;
  // HIGH-2: set by onError when it tears a cycle down during stop()'s
  // commit-wait. stop() checks it after the await so it does not clobber the
  // 'error' status back to 'idle' (and silently drop the partial transcript).
  private cycleErrored = false;
  private finalReceivedThisCycle = false;
  private duckPromise: Promise<void> | null = null;
  private streamingActive = false;
  /** How many chars of `partial` have already been streaming-pasted. */
  private streamedPrefixLen = 0;
  private overlay: OverlayWindow | null = null;
  private cycleId = 0;
  // Listeners we attach to the active client; tracked so we can detach them on
  // stop/error/dispose without leaking when the client is reused.
  private clientChunkListener: ((chunk: ChunkLike) => void) | null = null;
  private clientHandlers: {
    delta?: (text: string) => void;
    final?: (text: string) => void;
    error?: (err: Error) => void;
    close?: () => void;
    reconnecting?: () => void;
  } = {};
  /**
   * Snapshot of UI-window webContents to receive TRANSCRIPT_DELTA events,
   * captured once per cycle in `start()` and reused for the lifetime of
   * the cycle (issue #37). Previously each delta walked
   * `BrowserWindow.getAllWindows()` and enumerated 20+ times per second
   * during streaming. The audio renderer is filtered out via its
   * webContents id at capture time so deltas never leak to it.
   */
  private deltaTargets: WebContents[] = [];

  /**
   * Local STT mode (stt.engine === 'local'). When true, the OpenAI realtime
   * session is never opened: the recorded PCM chunks are buffered instead
   * and handed to the on-device server on key release.
   */
  private localMode = false;
  private localChunks: Buffer[] = [];
  private localBytes = 0;

  private maintenanceTimer: NodeJS.Timeout | null = null;
  private pendingConnectionRecycleReason: string | null = null;

  constructor(
    private audio: AudioBridge,
    overlay?: OverlayWindow,
    private readonly dictionary: UserDictionaryReader = emptyUserDictionary,
    private readonly transcriptLog?: TranscriptLogSink
  ) {
    this.overlay = overlay ?? null;
    // Idle maintenance: refresh the realtime session before the server's
    // 60-minute cap kills it. unref'd so it never holds the process open.
    this.maintenanceTimer = setInterval(() => this.maintenanceTick(), MAINTENANCE_INTERVAL_MS);
    if (typeof this.maintenanceTimer.unref === 'function') this.maintenanceTimer.unref();
  }

  /**
   * Runs once a minute. When no dictation is in flight and the current
   * session has aged past SESSION_REFRESH_AGE_MS, dispose the client and
   * prewarm a fresh one — reusing the well-tested dispose/prewarm paths so
   * the swap is invisible to the user. Skipped entirely mid-dictation; the
   * next tick catches up after the take completes.
   */
  private maintenanceTick(): void {
    if (this.disposed || this.inFlight) return;
    const client = this.client;
    if (!client || !client.isOpen()) return;
    // Fakes in tests may not implement sessionAgeMs — treat as age 0.
    if (typeof client.sessionAgeMs !== 'function') return;
    if (client.sessionAgeMs() < SESSION_REFRESH_AGE_MS) return;
    debug('DICTATION', 'proactive session refresh (approaching 60-min server cap)');
    this.detachClientListeners(client);
    this.client = null;
    try {
      client.dispose();
    } catch {
      /* ignore */
    }
    void this.prewarmConnection();
  }

  isActive(): boolean {
    return this.inFlight;
  }

  /** Push a watched dictionary update into an idle live Realtime session. */
  refreshDictionaryHints(): void {
    if (this.inFlight) {
      this.pendingDictionaryRefresh = true;
      return;
    }
    this.pendingDictionaryRefresh = false;
    this.client?.updateVocabularyHints(this.dictionary.getVocabularyHints());
  }

  /** Audio renderer failures during a take must abort immediately, not on the next hotkey press. */
  handleAudioError(message: string): void {
    if (!this.inFlight) return;
    this.abortInFlightCycle(`[error] ${message}`, message);
  }

  /** Release capture, volume, and the half-open socket before the OS sleeps. */
  handleSystemSuspend(): void {
    if (this.inFlight) {
      this.abortInFlightCycle('[error] system suspended', 'system suspended during dictation', false);
      return;
    }
    this.resetClientForReconnect();
  }

  /**
   * Dispose the current client and prewarm a fresh one. Called on power
   * resume / screen unlock: system sleep kills the TCP connection under the
   * socket without a FIN/RST, so the client keeps reporting isOpen() while
   * every appended chunk piles up in the send buffer and the take is lost
   * (issue #54). Also called on network changes. A request received
   * mid-dictation is deferred until the take finishes so the current audio
   * is not discarded. When suspend/lock already dropped the client, still
   * prewarm: otherwise the first take after every Win+L or sleep pays a cold
   * WS + TLS + session.update handshake (300-1000 ms) while the user is
   * already speaking.
   */
  recycleConnection(reason: string): void {
    if (this.disposed) return;
    if (this.inFlight) {
      this.pendingConnectionRecycleReason = reason;
      debug('DICTATION', `defer realtime connection recycle until take ends (${reason})`);
      return;
    }
    const client = this.client;
    debug('DICTATION', `recycle realtime connection (${reason})`);
    if (client) {
      this.detachClientListeners(client);
      this.client = null;
      try {
        client.dispose();
      } catch {
        /* ignore */
      }
    }
    this.quietPrewarm(0);
  }

  // Right after resume/unlock the network is often not up yet. Retry a few
  // times without flashing an error; a real failure still surfaces on the
  // next take through ensureConnected().
  private static readonly QUIET_PREWARM_RETRY_MS = [1_500, 4_000, 10_000];
  private quietPrewarmTimer: ReturnType<typeof setTimeout> | null = null;

  private quietPrewarm(attempt: number): void {
    if (this.quietPrewarmTimer) {
      clearTimeout(this.quietPrewarmTimer);
      this.quietPrewarmTimer = null;
    }
    if (this.disposed || this.inFlight || this.client?.isOpen()) return;
    // The local engine never uses the realtime socket: reconnecting it after
    // sleep or a network change only produced failed DNS lookups offline.
    if (settingsStore.get().stt.engine === 'local') return;
    this.ensureConnected().then(
      () => {
        if (!this.inFlight) this.updateStatus('idle');
      },
      (err: unknown) => {
        debug('DICTATION', `quiet prewarm #${attempt} failed: ${errMsg(err)}`);
        if (isMissingApiKeyError(err)) {
          if (!this.inFlight) this.updateStatus('unavailable');
          return;
        }
        const delay = DictationOrchestrator.QUIET_PREWARM_RETRY_MS[attempt];
        if (delay === undefined || this.disposed) return;
        this.quietPrewarmTimer = setTimeout(() => this.quietPrewarm(attempt + 1), delay);
        this.quietPrewarmTimer.unref?.();
      }
    );
  }

  async prewarmConnection(): Promise<void> {
    const engineSettings = settingsStore.get();
    if (engineSettings.stt.engine === 'local') {
      // Local engine: "prewarm" means making sure the on-device server is up
      // (it may need to load the model into memory the first time). No API
      // key is involved, so a failure only means "local engine unavailable".
      try {
        await localSttServer.ensureRunning(engineSettings.stt);
        if (!this.inFlight) this.updateStatus('idle');
      } catch (err) {
        debug('STT', `local server prewarm failed: ${errMsg(err)}`);
        if (!this.inFlight) this.updateStatus('unavailable');
      }
      return;
    }
    try {
      await this.ensureConnected();
      // Reset the tray/overlay back to 'idle' after a successful prewarm.
      // Two paths land here:
      //   1) Startup: status was 'idle' (no-op).
      //   2) onApiKeyChanged: status was 'unavailable' (the user just
      //      pasted a key); transition back to a usable state.
      // Guard with !inFlight so we never clobber a live cycle's
      // 'listening' or 'processing' state from a stray prewarm.
      if (!this.inFlight) {
        this.updateStatus('idle');
      }
    } catch (err) {
      debug('DICTATION', `prewarm failed: ${errMsg(err)}`);
      if (this.inFlight) return;
      if (isMissingApiKeyError(err)) {
        // No API key configured: 'unavailable' (setup needed). The
        // onApiKeyChanged hook in main/index.ts re-invokes prewarm once
        // the user pastes a key, which resolves and transitions to idle.
        this.updateStatus('unavailable');
      } else {
        // Any other failure (WS handshake rejected, session.update
        // rejected by the server, ready watchdog timeout, secure storage
        // error, etc.). Surface it — a silent prewarm failure here is
        // exactly how v0.1.8 looked alive while every dictation failed.
        this.updateStatus('error');
        this.reportTranscriptionError(errMsg(err));
      }
    }
  }

  async start(): Promise<void> {
    if (this.inFlight) return;
    this.inFlight = true;
    this.forwardingStarted = false;
    this.cancelRequested = false;
    this.partial = '';
    this.duckedThisCycle = false;
    this.cycleErrored = false;
    this.finalReceivedThisCycle = false;
    this.streamingActive = false;
    this.streamedPrefixLen = 0;
    // A previous cycle may have been abandoned mid-take; never carry local
    // buffering state (or a stale engine flag) into the new cycle.
    this.localMode = false;
    this.localChunks = [];
    this.localBytes = 0;
    const myCycle = ++this.cycleId;

    // Surface a recent renderer-side audio error before we burn a connection.
    const recentErr =
      typeof this.audio.getRecentAudioError === 'function'
        ? this.audio.getRecentAudioError(RECENT_AUDIO_ERROR_WINDOW_MS)
        : null;
    if (recentErr) {
      this.updateStatus('error');
      this.inFlight = false;
      broadcastToUiWindows(IPC.TRANSCRIPT_FINAL, `[error] ${recentErr}`);
      return;
    }

    // Short-circuit: if the user never set an API key (or it has been
    // cleared), the tray must reflect 'unavailable' (setup needed) rather
    // than 'error' (transient runtime failure). The onApiKeyChanged hook
    // in main/index.ts will call prewarmConnection() once the user pastes
    // a key, which transitions the tray back to 'idle'.
    //
    // Local engine: no OpenAI session and no API key are involved, so the
    // whole realtime path below is skipped (audio is buffered instead).
    if (settingsStore.get().stt.engine === 'local') {
      this.startLocal();
      return;
    }

    let apiKey: string | null = null;
    try {
      apiKey = await secureStore.getApiKey();
    } catch (err) {
      this.updateStatus('error');
      this.inFlight = false;
      broadcastToUiWindows(
        IPC.TRANSCRIPT_FINAL,
        `[error] secure storage unavailable: ${errMsg(err)}`
      );
      this.reportTranscriptionError('secure storage unavailable');
      return;
    }
    if (!apiKey) {
      this.updateStatus('unavailable');
      this.inFlight = false;
      return;
    }

    // Open the formatter's HTTPS connection while the user is speaking so the
    // post-transcript request does not pay for TCP + TLS.
    if (settingsStore.get().formatter.enabled) preconnectOpenAI();

    let client: RealtimeClient;
    try {
      // Emit 'connecting' from the dictation cycle itself, not inside
      // _doConnect: a startup/api-key prewarm may already own the in-flight
      // connect, and a hotkey press that joins it via ensureConnected's
      // coalescing would otherwise never observe the transition (the
      // prewarm "consumed" it). Warm path: ensureConnected returns the
      // open client immediately and the transition is idle → listening.
      if (!this.client?.isOpen()) this.updateStatus('connecting');
      client = await this.ensureConnected();
    } catch (err) {
      this.updateStatus('error');
      this.inFlight = false;
      broadcastToUiWindows(IPC.TRANSCRIPT_FINAL, `[error] ${errMsg(err)}`);
      this.reportTranscriptionError(errMsg(err));
      return;
    }

    if (myCycle !== this.cycleId || this.cancelRequested) {
      this.inFlight = false;
      this.updateStatus('idle');
      return;
    }

    void client;
    const settings = settingsStore.get();

    if (this.pendingDictionaryRefresh) {
      this.pendingDictionaryRefresh = false;
      client.updateVocabularyHints(this.dictionary.getVocabularyHints());
    }

    if (settings.ui.soundCuesEnabled) {
      this.audio.playBeep('start');
    }

    // Streaming insertion is clipboard-paste based; it does not apply to
    // the keystroke-based 'type' method, which always inserts the final
    // transcript in one pass.
    if (
      settings.insertion.streaming &&
      settings.insertion.method === 'paste' &&
      this.dictionary.getVocabularyHints().length === 0
    ) {
      this.streamingActive = streamingTyper.begin(
        settings.insertion.restoreClipboard,
        settings.insertion.pasteCompatibility,
        settings.insertion.excludeFromClipboardHistory
      );
      if (!this.streamingActive) {
        debug(
          'DICTATION',
          'streaming insertion busy from prior session — using final paste for this cycle'
        );
      }
    }

    const { startCount } = this.audio.beginForwarding();
    this.startCount = startCount;
    this.forwardingStarted = true;

    // Duck only after capture is open: the duck helper's process spawn has a
    // synchronous part that would otherwise delay the first syllable.
    if (settings.ui.duckOtherAudio) {
      this.duckedThisCycle = true;
      // Kick off non-blocking; stop() restores without awaiting.
      this.duckPromise = audioDuck.duck(settings.ui.duckLevel).catch((err) => {
        debug('DICTATION', `duck failed: ${errMsg(err)}`);
        this.duckedThisCycle = false;
      });
    }
    // Snapshot UI windows for delta broadcasts now, so the per-delta hot
    // path does not enumerate BrowserWindow.getAllWindows() 20+ times per
    // second (issue #37). The audio renderer is excluded explicitly via
    // its webContents id — it has no business receiving transcript text.
    this.refreshDeltaTargets();
    this.updateStatus('listening');
  }

  private refreshDeltaTargets(): void {
    const audioWcId = this.audio.getWebContentsId();
    const targets: WebContents[] = [];
    for (const win of BrowserWindow.getAllWindows()) {
      try {
        if (win.isDestroyed()) continue;
        const wc = win.webContents;
        if (wc.isDestroyed()) continue;
        if (audioWcId !== null && audioWcId !== undefined && wc.id === audioWcId) continue;
        targets.push(wc);
      } catch {
        // A BrowserWindow can be destroyed between getAllWindows() and the
        // webContents property read. Skip that race instead of crashing main.
      }
    }
    this.deltaTargets = targets;
  }

  /**
   * User cancel (Esc): drop the take without pasting, keep the warm socket.
   * Supersedes any stop() in progress via cycleId, which bails at its next
   * cycle check — including the one right before pasting.
   */
  cancel(): boolean {
    if (!this.inFlight) return false;
    debug('DICTATION', 'take cancelled by user');
    this.cycleId++;
    this.cancelRequested = true;
    if (this.pendingFinal) this.pendingFinal('');
    this.clearPendingFinalTimer();
    if (this.forwardingStarted) {
      this.audio.endForwarding(this.startCount);
      if (this.localMode) this.endLocalCapture();
      else if (this.client?.isOpen()) this.client.clearInput();
    }
    this.inFlight = false;
    this.forwardingStarted = false;
    this.deltaTargets = [];
    if (this.duckedThisCycle) {
      this.duckedThisCycle = false;
      void audioDuck.restore().catch(() => {
        /* best-effort */
      });
    }
    if (this.streamingActive) {
      this.streamingActive = false;
      void streamingTyper.end().catch(() => {
        /* best-effort */
      });
    }
    if (settingsStore.get().ui.soundCuesEnabled) this.audio.playBeep('stop');
    this.updateStatus('idle');
    this.onCancelled?.();
    // A network-change recycle deferred during this take runs now, as it
    // would have in finishCycle().
    const recycleReason = this.pendingConnectionRecycleReason;
    this.pendingConnectionRecycleReason = null;
    if (recycleReason) this.recycleConnection(recycleReason);
    return true;
  }

  private onCancelled: (() => void) | null = null;

  /** Notified after a user cancel (main/index.ts resets toggle hotkeys). */
  setCancelListener(cb: (() => void) | null): void {
    this.onCancelled = cb;
  }

  /**
   * Local engine counterpart of start()'s post-connect half. The mic is
   * opened exactly like the OpenAI path, but the PCM chunks are buffered
   * instead of streamed over a WebSocket. Streaming insertion is not
   * available in local mode (there are no interim transcripts), so the take
   * is inserted once on release.
   */
  private startLocal(): void {
    const settings = settingsStore.get();
    this.localMode = true;
    this.localChunks = [];
    this.localBytes = 0;

    if (settings.ui.duckOtherAudio) {
      this.duckedThisCycle = true;
      this.duckPromise = audioDuck.duck(settings.ui.duckLevel).catch((err) => {
        debug('DICTATION', `duck failed: ${errMsg(err)}`);
        this.duckedThisCycle = false;
      });
    }
    // Warm the server in the background: the user can start speaking
    // immediately, and the (possibly slow) first model load overlaps with
    // the take instead of blocking the microphone.
    void localSttServer.ensureRunning(settings.stt).catch((err) => {
      debug('STT', `local server start failed: ${errMsg(err)}`);
    });
    if (settings.ui.soundCuesEnabled) {
      this.audio.playBeep('start');
    }

    const { startCount } = this.audio.beginForwarding();
    this.startCount = startCount;
    this.forwardingStarted = true;
    this.audio.setChunkListener((chunk) => this.collectLocalChunk(chunk));
    this.refreshDeltaTargets();
    this.updateStatus('listening');
  }

  /**
   * Leave local capture: drop the buffered take and hand the audio bridge back
   * to the warm OpenAI socket's listener (it is attached once per connection),
   * so switching the engine back to OpenAI keeps delivering audio.
   */
  private endLocalCapture(): void {
    this.audio.setChunkListener(this.clientChunkListener);
    this.localMode = false;
    this.localChunks = [];
    this.localBytes = 0;
  }

  /** Append one recorded chunk (24 kHz mono PCM16) to the local take buffer. */
  private collectLocalChunk(chunk: ChunkLike): void {
    if (!this.localMode) return;
    let data: Buffer | null = null;
    if ('data' in chunk && chunk.data) data = Buffer.from(chunk.data);
    else if ('base64' in chunk && chunk.base64) data = Buffer.from(chunk.base64, 'base64');
    if (!data || data.length === 0) return;
    const room = LOCAL_MAX_PCM_BYTES - this.localBytes;
    if (room <= 0) return;
    const piece = data.length > room ? data.subarray(0, room) : data;
    this.localChunks.push(piece);
    this.localBytes += piece.length;
  }

  /** Drain the buffered take into one little-endian Int16Array. */
  private takeLocalPcm(): Int16Array {
    const all = Buffer.concat(this.localChunks);
    this.localChunks = [];
    this.localBytes = 0;
    const samples = Math.floor(all.length / 2);
    const pcm = new Int16Array(samples);
    for (let i = 0; i < samples; i++) pcm[i] = all.readInt16LE(i * 2);
    return pcm;
  }

  /**
   * Local engine counterpart of stop(): close the mic, POST the buffered
   * take to 127.0.0.1, then run the same post-processing / insertion path
   * the OpenAI transcript uses (replacements, dictionary, file tags,
   * formatter). Without an OpenAI API key the formatter step is skipped by
   * postprocess/formatter.ts and the text is still pasted.
   */
  private async stopLocal(): Promise<void> {
    const myCycle = this.cycleId;
    this.updateStatus('processing');
    const settings = settingsStore.get();
    // Same worklet drain as the OpenAI path so the last syllable is not clipped.
    if (typeof this.audio.drainForwarding === 'function') {
      await this.audio.drainForwarding(80);
      if (myCycle !== this.cycleId || !this.inFlight) return;
    }
    const { delivered, maxLevel } = this.audio.endForwarding(this.startCount);
    this.forwardingStarted = false;
    const pcm = this.takeLocalPcm();
    this.endLocalCapture();
    debug(
      'DICTATION',
      `local take: delivered=${delivered} maxLevel=${maxLevel.toFixed(4)} samples=${pcm.length}`
    );

    if (settings.ui.soundCuesEnabled) {
      this.audio.playBeep('stop');
    }

    // Restore the ducked volume as soon as the microphone is closed —
    // recognition can take a few seconds on CPU and the user should not be
    // left with a quiet system while they wait.
    if (this.duckedThisCycle) {
      this.duckedThisCycle = false;
      try {
        if (this.duckPromise) await this.duckPromise;
      } catch {
        /* ignore */
      }
      this.duckPromise = null;
      try {
        await audioDuck.restore();
      } catch (err) {
        process.stderr.write(`[dictation] duck restore failed: ${errMsg(err)}\n`);
      }
    }

    const silentTake = maxLevel < SPEECH_RMS_THRESHOLD;
    const enoughChunks = delivered >= MIN_CHUNKS;
    let final = '';

    if (!enoughChunks) {
      debug('DICTATION', `skip local transcribe: delivered=${delivered} (<${MIN_CHUNKS})`);
    } else if (silentTake) {
      this.handleEmptyTake(true, settings);
    } else {
      try {
        // Await the (possibly still in-flight) server start kicked off by
        // startLocal(): the first model load can outlast a short take.
        await localSttServer.ensureRunning(settings.stt);
        final = await transcribeWithLocalStt(pcm, settings.stt.localUrl);
      } catch (err) {
        this.reportLocalSttError(err, settings);
      }
    }

    if (myCycle !== this.cycleId) {
      return;
    }

    try {
      if (final.trim().length === 0) return;

      // Identical insertion path to stopCycle() (OpenAI). Kept duplicated so
      // the cloud path stays untouched; keep the two in sync.
      const active = await getActiveWindow();
      const processed = await postProcessorPipeline.run(final, {
        settings,
        activeWindowTitle: active?.title,
        activeWindowApp: active?.app
      });
      // Cancelled (Esc) while formatting: never paste.
      if (myCycle !== this.cycleId) return;

      broadcastToUiWindows(IPC.TRANSCRIPT_FINAL, processed);
      try {
        const ins = settings.insertion;
        const typed =
          ins.method === 'type' &&
          isAsciiTypeable(processed) &&
          (await typeTextDirect(processed));
        if (!typed) {
          await pasteText(
            processed,
            ins.restoreClipboard,
            ins.pasteCompatibility,
            ins.excludeFromClipboardHistory
          );
        }
      } catch (err) {
        debug('DICTATION', `insert failed: ${errMsg(err)}`);
      }
      this.tryAddHistory(processed, delivered, active?.app);
    } finally {
      this.finishCycle(myCycle);
    }
  }

  /**
   * Turn a local-engine failure into localized, actionable guidance. Raw
   * technical detail stays in the debug log (never in the UI banner).
   */
  private reportLocalSttError(err: unknown, settings: Settings): void {
    const lang = settings.ui.uiLanguage;
    const code = (err as { code?: unknown } | null)?.code;
    let key = 'error.localSttFailed';
    if (code === 'unreachable' || code === 'invalid-url') key = 'error.localSttUnavailable';
    else if (code === 'timeout') key = 'error.localSttTimeout';
    else if (code === 'not-configured') key = 'error.localSttNotConfigured';
    debug('STT', `local transcription failed [${String(code ?? 'unknown')}]: ${errMsg(err)}`);
    const message = t(key, lang);
    broadcastToUiWindows(IPC.TRANSCRIPT_FINAL, `[error] ${message}`);
    this.reportNotice(message);
  }

  stop(): Promise<void> {
    if (this.stopPromise) return this.stopPromise;
    if (!this.inFlight) return Promise.resolve();
    const running = this.stopCycle();
    const tracked = running.finally(() => {
      if (this.stopPromise === tracked) this.stopPromise = null;
    });
    this.stopPromise = tracked;
    return tracked;
  }

  private async stopCycle(): Promise<void> {
    if (this.localMode) {
      await this.stopLocal();
      return;
    }

    if (!this.forwardingStarted) {
      // start() has set inFlight but is still awaiting secure storage or the
      // warm/open-client microtask. Cancel regardless of socket state so its
      // continuation can never begin forwarding after this stop returns.
      this.cancelRequested = true;
      this.cycleId++;
      this.inFlight = false;
      this.updateStatus('idle');
      debug('DICTATION', 'stop arrived before audio forwarding began');
      return;
    }

    if (!this.client || !this.client.isOpen()) {
      // Stop arrived before ensureConnected resolved (user tapped the
      // hotkey faster than the WS handshake). The connect path checks
      // `cancelRequested` and bails. Crucially, reset `inFlight` here
      // so the NEXT `start()` is not blocked indefinitely — without this
      // line, the orchestrator silently refuses every subsequent
      // dictation until app restart (issue #3).
      this.cancelRequested = true;
      this.inFlight = false;
      this.forwardingStarted = false;
      this.updateStatus('idle');
      debug('DICTATION', 'stop arrived before connect');
      return;
    }

    const myCycle = this.cycleId;
    this.updateStatus('processing');
    const settings = settingsStore.get();
    // Drain the worklet's partial chunk (the end of the last syllable) before
    // closing the gate; previously it was discarded and sentence endings
    // like 「です」 were clipped. The ack also replaces a blind flush sleep.
    const canDrain = typeof this.audio.drainForwarding === 'function';
    if (canDrain) {
      await this.audio.drainForwarding(80);
      if (myCycle !== this.cycleId || !this.inFlight) return;
    }
    const { delivered, maxLevel } = this.audio.endForwarding(this.startCount);
    this.forwardingStarted = false;
    debug('DICTATION', `delivered=${delivered} chunks maxLevel=${maxLevel.toFixed(4)}`);

    if (settings.ui.soundCuesEnabled) {
      this.audio.playBeep('stop');
    }

    // Recording is over, so bring the volume back now, in the background,
    // instead of awaiting a process spawn between transcript and paste.
    if (this.duckedThisCycle) {
      this.duckedThisCycle = false;
      const ducking = this.duckPromise;
      this.duckPromise = null;
      void (async () => {
        try {
          if (ducking) await ducking;
        } catch {
          /* ignore */
        }
        try {
          await audioDuck.restore();
        } catch (err) {
          debug('DICTATION', `duck restore failed: ${errMsg(err)}`);
        }
      })();
    }

    // Without the drain handshake (test doubles), keep the old brief flush
    // window so in-flight chunk IPC lands before commit (issue #8).
    if (!canDrain) await sleep(20);

    // The drain/flush above yields the event loop. A WS close (onClose) or a
    // before-quit dispose() can null `this.client` or drop it to CLOSING
    // meanwhile. If so, that path already reset state and surfaced any error —
    // bail cleanly here instead of dereferencing a null client (crash) or
    // emitting a second, contradictory banner. Restore the duck/streaming we
    // grabbed for this cycle in case onClose ran after we'd flipped inFlight.
    if (!this.client || !this.client.isOpen()) {
      if (myCycle === this.cycleId) {
        this.inFlight = false;
        this.forwardingStarted = false;
        this.updateStatus('idle');
        if (this.duckedThisCycle) {
          this.duckedThisCycle = false;
          void audioDuck.restore().catch(() => {
            /* best-effort */
          });
        }
        if (this.streamingActive) {
          this.streamingActive = false;
          void streamingTyper.end().catch(() => {
            /* best-effort */
          });
        }
      }
      debug('DICTATION', 'stop: client closed during flush window — abandoning take');
      return;
    }

    let final = '';
    const client = this.client;
    // A take is "silent" when its peak energy never rose above the noise
    // floor — the live-but-silent mic case (digital zeros). Don't even try
    // to commit those: transcribing silence wastes a round-trip and the
    // commit gate below would reject it anyway.
    const silentTake = maxLevel < SPEECH_RMS_THRESHOLD;
    const enoughChunks = delivered >= MIN_CHUNKS;

    // `commit()` returns false when less than 100 ms of audio actually
    // reached the server (silent mic, or appends dropped by a connection
    // blip) — refusing client-side is what keeps the raw "buffer too small …
    // 0.00ms of audio" server error from ever reaching the user.
    let committed = false;
    if (enoughChunks && client.isOpen() && !silentTake) {
      committed = client.commit();
    }
    // Look up the foreground app while the server transcribes, rather than
    // after the transcript arrives (it is also the window the user dictated
    // into, which is the one that matters).
    const activePromise = committed
      ? getActiveWindow().catch(() => null)
      : null;

    // One-line diagnostic per take — the single most useful record for
    // explaining a "became unusable" stall after the fact (see debug log file).
    debug(
      'DICTATION',
      `take result: delivered=${delivered} maxLevel=${maxLevel.toFixed(4)} ` +
        `isOpen=${client.isOpen()} enoughChunks=${enoughChunks} silent=${silentTake} committed=${committed}`
    );

    if (committed) {
      this.consecutiveSilentTakes = 0;
      final = await new Promise<string>((resolve) => {
        this.clearPendingFinalTimer();
        this.pendingFinalTimer = setTimeout(() => {
          this.pendingFinal = null;
          this.pendingFinalTimer = null;
          resolve(this.partial);
        }, finalTimeoutMs(delivered * CHUNK_MS));
        this.pendingFinal = (text: string) => {
          this.clearPendingFinalTimer();
          this.pendingFinal = null;
          resolve(text);
        };
        // commit() was already sent above; just await the final here.
      });
    } else if (enoughChunks) {
      // The user dictated long enough, but nothing usable reached the
      // server. Discard any partial server buffer so it can't bleed into
      // the next take, then guide the user instead of failing silently.
      if (client.isOpen()) client.clearInput();
      this.handleEmptyTake(silentTake, settings);
    } else {
      // Sub-threshold tap (accidental key press, no speech) — a no-op, as
      // before. No banner: nagging on every stray tap would be worse.
      debug('DICTATION', `skip commit: delivered=${delivered} (<${MIN_CHUNKS})`);
    }

    // If the cycle was superseded while we awaited the final, bail.
    if (myCycle !== this.cycleId) {
      return;
    }

    // onError already tore down this cycle and set 'error' status during the
    // commit-wait; do not clobber it back to 'idle' or re-run teardown.
    if (this.cycleErrored) return;

    if (isSilenceHallucination(final)) {
      debug('DICTATION', 'dropped a stock silence hallucination');
      final = '';
    }

    const rawFinal = final;
    final = this.dictionary.apply(final);
    if (rawFinal.trim().length > 0) {
      void this.transcriptLog?.append(rawFinal, final).catch((err) => {
        debug('DICTATION', `transcript learning log failed: ${errMsg(err)}`);
      });
    }

    // Streaming mode: the tail of `final` may not have been pasted yet
    // (the last delta could arrive after we drain). Push the remaining
    // suffix and end the streaming session. NO post-processing in this
    // mode — the user explicitly opted into raw streaming.
    if (this.streamingActive) {
      const tail = final.slice(this.streamedPrefixLen);
      if (tail) streamingTyper.append(tail);
      try {
        await streamingTyper.end();
      } catch (err) {
        debug('DICTATION', `streamingTyper.end failed: ${errMsg(err)}`);
      }
      this.streamingActive = false;
      this.streamedPrefixLen = 0;
      // Still record history (raw transcript).
      if (final.trim().length > 0) {
        broadcastToUiWindows(IPC.TRANSCRIPT_FINAL, final);
        this.tryAddHistory(final, delivered);
      }
      this.finishCycle(myCycle);
      return;
    }

    if (final.trim().length === 0) {
      this.finishCycle(myCycle);
      return;
    }

    try {
      // Active window context (best-effort, cached). Used by the formatter
      // for app-aware behavior and by history for the `app` field.
      //
      // Issue #35 — threat model: the `title` and `app` strings returned by
      // get-windows are OS-derived and effectively attacker-controlled at the
      // edges (the foreground window can be ANY application, and an adversary
      // who can rename a window title can plant arbitrary content). Today
      // neither value flows into any LLM prompt — `app` is stored in history
      // and `title` is passed via `activeWindowTitle` on the pipeline context
      // but no registered processor (formatter/replacements/fileTags)
      // interpolates it into a prompt sent to OpenAI. If a future processor
      // or formatter change wires the active-window title (or process name)
      // into a system/user prompt, it MUST escape the value first using
      // `sanitizePromptValue()` from `@main/postprocess/formatter` —
      // otherwise a window title containing newlines or quotes could inject
      // arbitrary directives into the formatter prompt.
      const active = await (activePromise ?? getActiveWindow());

      // Post-processing pipeline: formatter (if enabled) → replacements →
      // file tags. Each step is best-effort; failures fall through.
      // The formatter resolves the API key lazily from secureStore.
      const processed = await postProcessorPipeline.run(final, {
        settings,
        activeWindowTitle: active?.title,
        activeWindowApp: active?.app
      });
      // Cancelled (Esc) while formatting: never paste.
      if (myCycle !== this.cycleId) return;

      broadcastToUiWindows(IPC.TRANSCRIPT_FINAL, processed);
      try {
        const ins = settings.insertion;
        // 'type' mode synthesizes keystrokes (Windows). KEYEVENTF_UNICODE is
        // reliable for ASCII regardless of IME state, but an active IME
        // (Japanese/Chinese/Korean) intercepts and garbles non-ASCII VK_PACKET
        // injection (the "fine in half-width English, garbled in Japanese"
        // symptom). So non-ASCII text is routed through the IME-safe paste path
        // even in 'type' mode. typeTextDirect returns false when nothing was
        // injected (non-Windows / module missing); only then is a paste fallback
        // safe, since a partial type must not be followed by a full paste.
        const typed =
          ins.method === 'type' &&
          isAsciiTypeable(processed) &&
          (await typeTextDirect(processed));
        if (!typed) {
          await pasteText(
            processed,
            ins.restoreClipboard,
            ins.pasteCompatibility,
            ins.excludeFromClipboardHistory
          );
        }
      } catch (err) {
        debug('DICTATION', `insert failed: ${errMsg(err)}`);
      }
      this.tryAddHistory(processed, delivered, active?.app);
    } finally {
      // Keep the lifecycle usable even if an unexpected active-window or
      // post-processing failure escapes its best-effort boundary.
      this.finishCycle(myCycle);
    }
  }

  /** Detach all listeners and tear down the realtime client. */
  dispose(): void {
    this.disposed = true;
    this.pendingConnectionRecycleReason = null;
    this.cancelRequested = true;
    this.cycleId++;
    if (this.maintenanceTimer) {
      clearInterval(this.maintenanceTimer);
      this.maintenanceTimer = null;
    }
    if (this.quietPrewarmTimer) {
      clearTimeout(this.quietPrewarmTimer);
      this.quietPrewarmTimer = null;
    }
    this.clearPendingFinalTimer();
    this.detachClientListeners();
    if (this.client) {
      try {
        this.client.dispose();
      } catch {
        /* ignore */
      }
      this.client = null;
    }
    this.audio.setChunkListener(null);
    this.localMode = false;
    this.localChunks = [];
    this.localBytes = 0;
    // HIGH-2: when dispose() lands mid-cycle (e.g. on `before-quit`),
    // release everything else we may have grabbed for the dictation:
    //   - audio duck (otherwise the user's system volume stays low)
    //   - streaming typer (otherwise its debounce timer + clipboard
    //     save linger past app quit)
    //   - audio forwarding (otherwise the audio renderer keeps
    //     piping samples to a dead consumer)
    // All three are fire-and-forget — we cannot await in dispose().
    this.inFlight = false;
    this.forwardingStarted = false;
    this.streamingActive = false;
    this.deltaTargets = [];
    if (this.duckedThisCycle) {
      this.duckedThisCycle = false;
      void audioDuck.restore().catch(() => {
        /* best-effort on shutdown */
      });
    }
    void streamingTyper.end().catch(() => {
      /* best-effort on shutdown */
    });
    try {
      this.audio.endForwarding(this.startCount);
    } catch {
      /* best-effort on shutdown */
    }
  }

  /**
   * Tear down an in-flight cycle interrupted by a transport-level failure
   * (WS closed, or a silent auto-reconnect mid-dictation). Releases every
   * resource the cycle grabbed and surfaces the error. Shared by onClose's
   * mid-flight branch and onReconnecting so the two stay in lock-step.
   */
  private abortInFlightCycle(
    broadcastMsg: string,
    reportMsg: string,
    surfaceError = true
  ): void {
    this.cycleId++;
    this.cancelRequested = true;
    if (this.pendingFinal) this.pendingFinal('');
    this.clearPendingFinalTimer();
    this.inFlight = false;
    this.forwardingStarted = false;
    this.deltaTargets = [];
    this.duckedThisCycle = false;
    this.audio.endForwarding(this.startCount);
    this.audio.setChunkListener(null);
    void audioDuck.restore();
    if (this.streamingActive) {
      void streamingTyper.end().catch((e) =>
        debug(
          'DICTATION',
          `streamingTyper.end rejected: ${e instanceof Error ? e.message : String(e)}`
        )
      );
      this.streamingActive = false;
    }
    this.resetClientForReconnect();
    if (surfaceError) {
      this.updateStatus('error');
      broadcastToUiWindows(IPC.TRANSCRIPT_FINAL, broadcastMsg);
      this.reportTranscriptionError(reportMsg);
    } else {
      this.updateStatus('idle');
    }
  }

  private clearPendingFinalTimer(): void {
    if (this.pendingFinalTimer) {
      clearTimeout(this.pendingFinalTimer);
      this.pendingFinalTimer = null;
    }
  }

  private detachClientListeners(target?: RealtimeClient | null): void {
    // Pass `target` explicitly when cleaning up a client that is no longer
    // `this.client` (e.g. an old instance about to be superseded by a
    // replacement). Defaults to `this.client` for normal teardown.
    const client = target === undefined ? this.client : target;
    if (client) {
      if (this.clientHandlers.delta) client.off('delta', this.clientHandlers.delta);
      if (this.clientHandlers.final) client.off('final', this.clientHandlers.final);
      if (this.clientHandlers.error) client.off('error', this.clientHandlers.error);
      if (this.clientHandlers.close) client.off('close', this.clientHandlers.close);
      if (this.clientHandlers.reconnecting)
        client.off('reconnecting', this.clientHandlers.reconnecting);
    }
    this.clientHandlers = {};
    if (this.clientChunkListener) {
      this.audio.setChunkListener(null);
      this.clientChunkListener = null;
    }
  }

  private tryAddHistory(text: string, deliveredChunks: number, app?: string): void {
    try {
      const entry = historyStore.add({
        transcript: text,
        durationMs: deliveredChunks * CHUNK_MS,
        ...(app ? { app } : {})
      });
      broadcastToUiWindows(IPC.HISTORY_CHANGED, entry);
    } catch (err) {
      debug('DICTATION', `history.add failed: ${errMsg(err)}`);
    }
  }

  private finishCycle(myCycle: number): void {
    if (myCycle !== this.cycleId || this.cycleErrored) return;
    this.inFlight = false;
    this.forwardingStarted = false;
    this.deltaTargets = [];
    this.updateStatus('idle');
    if (this.pendingDictionaryRefresh) this.refreshDictionaryHints();
    const recycleReason = this.pendingConnectionRecycleReason;
    this.pendingConnectionRecycleReason = null;
    if (recycleReason) this.recycleConnection(recycleReason);
  }

  private updateStatus(status: DictationStatus): void {
    setStatus(status);
    this.overlay?.setStatus(status);
    if (status === 'connecting' || status === 'listening' || status === 'processing') {
      armCancelKey(() => {
        this.cancel();
      });
    } else {
      disarmCancelKey();
    }
  }

  /**
   * Surface a realtime/server-side dictation failure as a SYSTEM_ERROR
   * banner in the Settings UI (v0.1.8 incident: server errors after
   * session.created were downgraded to a TRANSCRIPT_FINAL '[error]…' token
   * and a tray color — invisible unless a transcript view happened to be
   * open, so every dictation failed silently). Same wiring as
   * main/index.ts's paste/duck/autoLaunch error surfacing.
   */
  private reportTranscriptionError(message: string): void {
    broadcastToUiWindows(IPC.SYSTEM_ERROR, {
      source: 'transcription',
      message,
      kind: 'transient'
    });
  }

  /**
   * A take captured no usable audio. Turn that into actionable, localized
   * guidance instead of the cryptic raw server error the old path surfaced:
   *
   *  - Had energy but didn't land server-side  → connection hiccup.
   *  - Silent (live-but-silent mic), first time → gentle "no audio detected".
   *  - Silent again (the bridge's silence watchdog already rebuilt the mic
   *    and it's STILL dead) → the device itself is the problem; force a fresh
   *    rebuild and tell the user to free the mic / check their input device.
   */
  private handleEmptyTake(silentTake: boolean, settings: Settings): void {
    const lang = settings.ui.uiLanguage;
    if (!silentTake) {
      // Energy WAS captured but nothing reached the server — the realtime
      // socket is closed, half-open, or back-pressured (its send buffer never
      // drained). Left alone, every subsequent take fails the same way and the
      // app "becomes unusable". Tear the client down so the NEXT dictation
      // reconnects on a fresh socket; this take's audio is already lost, so the
      // notice asks the user to retry — which now succeeds.
      this.resetClientForReconnect();
      this.reportNotice(t('error.audioNotSent', lang));
      return;
    }
    this.consecutiveSilentTakes++;
    if (this.consecutiveSilentTakes >= 2) {
      // Proactively rebuild in case the per-cycle watchdog didn't trip this
      // time; recapture() is a no-op when capture isn't active.
      this.audio.recapture();
      this.reportNotice(t('error.micUnavailable', lang));
    } else {
      this.reportNotice(t('error.noAudioDetected', lang));
    }
  }

  /**
   * User-facing, already-localized guidance (not a raw error). Uses the
   * 'notice' source so the Settings banner renders the message verbatim,
   * without the technical "source:" prefix applied to real errors.
   */
  private reportNotice(message: string): void {
    broadcastToUiWindows(IPC.SYSTEM_ERROR, { source: 'notice', message, kind: 'transient' });
  }

  /**
   * Drop the current realtime client so the NEXT dictation builds a fresh one.
   * Called when a take had real audio energy but nothing reached the server —
   * the socket is dead/half-open/back-pressured and would keep swallowing every
   * future take. `ensureConnected()` in the next `start()` reconnects lazily.
   */
  private resetClientForReconnect(): void {
    // A connection failure is NOT a silent-mic streak — clear the counter so
    // the next genuinely-silent take starts the escalation from level 1 ("no
    // audio detected") instead of jumping to the mic-unavailable guidance.
    this.consecutiveSilentTakes = 0;
    // A transport reset already fulfills any recycle requested during this
    // take; do not carry it into a later healthy connection.
    this.pendingConnectionRecycleReason = null;
    const old = this.client;
    if (!old) return;
    this.detachClientListeners(old);
    this.client = null;
    try {
      old.dispose();
    } catch {
      /* ignore */
    }
    debug('DICTATION', 'reset realtime client after undelivered audio — reconnect on next take');
  }

  private broadcastDelta(text: string): void {
    // Hot path: 20+ calls/sec during streaming. Use the per-cycle snapshot
    // (issue #37) instead of enumerating BrowserWindow.getAllWindows().
    for (const wc of this.deltaTargets) {
      try {
        if (wc.isDestroyed()) continue;
        wc.send(IPC.TRANSCRIPT_DELTA, text);
      } catch {
        // Window closed during the current streaming cycle.
      }
    }
  }

  private ensureConnected(): Promise<RealtimeClient> {
    // Fast path: an already-open client serves all callers — unless its
    // send buffer holds undrained bytes at take start (nothing has been
    // appended yet, so a healthy socket reports 0). That signature means a
    // half-open TCP connection left over from sleep or a network drop
    // (issue #54): fall through to _doConnect, which disposes it and
    // builds a replacement. Fakes in tests may not implement
    // pendingBufferedBytes — treat as 0 (healthy).
    if (this.client && this.client.isOpen()) {
      const stale =
        typeof this.client.pendingBufferedBytes === 'function' &&
        this.client.pendingBufferedBytes() > 0;
      if (!stale) return Promise.resolve(this.client);
      debug('DICTATION', 'stale realtime socket (undrained send buffer) — rebuilding connection');
    }
    // Coalesce concurrent callers onto the SAME in-flight connect attempt.
    // The promise is cleared inside _doConnect's finally — never here —
    // so a second caller cannot observe a null `connectPromise` mid-build
    // and spawn a duplicate RealtimeClient (issue #20).
    if (this.connectPromise) return this.connectPromise;
    this.connectPromise = this._doConnect().finally(() => {
      this.connectPromise = null;
    });
    return this.connectPromise;
  }

  private async _doConnect(): Promise<RealtimeClient> {
    // Reclaim any stale prior client before building a replacement.
    // ensureConnected's fast path already returns early when
    // this.client.isOpen(), so _doConnect only runs when this.client is null
    // or a non-open (reconnecting/closed) client. A silent auto-reconnect
    // (handleClose schedules a retry WITHOUT emitting 'close', so onClose
    // never nulls this.client) leaves this.client pointing at a non-open
    // client whose reconnect timer + authenticated WS stay alive. Without
    // detaching+disposing it here, the new client below orphans the old one
    // and its onDelta/onClose keep firing into the active cycle (leak fix).
    // detachClientListeners MUST run before this.clientHandlers is
    // reassigned so it references the old handlers.
    if (this.client) {
      this.detachClientListeners(this.client);
      try {
        this.client.dispose();
      } catch {
        /* ignore */
      }
      this.client = null;
    }

    let apiKey: string | null;
    try {
      apiKey = await secureStore.getApiKey();
    } catch (err) {
      throw new Error(`secure storage unavailable: ${errMsg(err)}`);
    }
    if (!apiKey) throw new Error('OpenAI API key is not set');

    const settings = settingsStore.get();
    const client = new RealtimeClient({
      apiKey,
      language: settings.language === 'auto' ? undefined : settings.language,
      vadEnabled: false,
      vocabularyHints: this.dictionary.getVocabularyHints()
    });

    const onDelta = (text: string): void => {
      this.partial += text;
      this.broadcastDelta(this.partial);
      // Streaming insertion: flush the new tail to the streaming typer.
      if (this.streamingActive) {
        const tail = this.partial.slice(this.streamedPrefixLen);
        if (tail) {
          streamingTyper.append(tail);
          this.streamedPrefixLen = this.partial.length;
        }
      }
    };
    const onFinal = (text: string): void => {
      this.finalReceivedThisCycle = true;
      if (this.pendingFinal) this.pendingFinal(text);
    };
    const onError = (err: Error): void => {
      debug('REALTIME', err.message);
      if (this.inFlight && this.finalReceivedThisCycle) {
        // The transcript is already authoritative and may be in formatter /
        // paste. A late transport error must not discard that user content.
        // Retire the socket for the next take and let stopCycle finish.
        debug('REALTIME', 'late error after final; preserving finalized transcript');
        this.resetClientForReconnect();
        return;
      }
      broadcastToUiWindows(IPC.TRANSCRIPT_FINAL, `[error] ${err.message}`);
      this.reportTranscriptionError(err.message);
      if (this.pendingFinal) {
        this.pendingFinal('');
      }
      if (this.inFlight) {
        this.inFlight = false;
        // HIGH-2: mark the cycle errored so a stop() awaiting pendingFinal in
        // its commit-wait does not resume and clobber 'error' back to 'idle'.
        this.cycleErrored = true;
        this.duckedThisCycle = false;
        this.audio.endForwarding(this.startCount);
        this.audio.setChunkListener(null);
        void audioDuck.restore();
        if (this.streamingActive) {
          void streamingTyper.end().catch((e) =>
            debug(
              'DICTATION',
              `streamingTyper.end rejected: ${e instanceof Error ? e.message : String(e)}`
            )
          );
          this.streamingActive = false;
        }
        this.updateStatus('error');
      }
      this.resetClientForReconnect();
    };
    const onReconnecting = (): void => {
      // The WS dropped mid-dictation and the client is silently
      // auto-reconnecting (handleClose emits 'reconnecting' without emitting
      // 'close'). Because vadEnabled is false the server discards the
      // in-progress input_audio_buffer on the fresh session, so this cycle is
      // unrecoverable — abort it loudly instead of leaving inFlight=true with
      // the tray stuck on 'listening'.
      if (this.inFlight) {
        this.abortInFlightCycle('[error] connection lost', 'connection lost mid-dictation');
      }
    };
    const onClose = (): void => {
      // A clean close after `commit` should resolve pendingFinal, not
      // reject — the server may have closed us right after the final.
      const wasAwaitingFinal = this.pendingFinal !== null;
      if (wasAwaitingFinal && this.pendingFinal) {
        this.pendingFinal(this.partial);
      }
      const isOurClient = this.client === client;
      if (isOurClient) {
        // Detach listeners from the now-defunct client BEFORE clearing
        // the reference. Without this, if anything (auto-reconnect,
        // late events) caused the old EventEmitter to fire again, the
        // stale onDelta would keep mutating `this.partial` even after
        // a replacement client has been built (issue #21).
        this.detachClientListeners(client);
        this.client = null;
      }
      // If the WS reconnects mid-flight, do not keep state — surface the
      // error and reset.
      if (this.inFlight && !wasAwaitingFinal) {
        this.abortInFlightCycle('[error] connection closed', 'connection closed mid-dictation');
      } else if (isOurClient && !wasAwaitingFinal) {
        // H7: WS closed (likely reconnect-attempts exhausted) while no
        // dictation was in flight. Previously the tray stayed on
        // whatever status it had — silently, the next dictation press
        // would also fail because the client is gone. Mark error so
        // the tray reflects reality; the next start() reconnects.
        this.updateStatus('error');
      }
    };

    this.clientHandlers = {
      delta: onDelta,
      final: onFinal,
      error: onError,
      close: onClose,
      reconnecting: onReconnecting
    };
    client.on('delta', onDelta);
    client.on('final', onFinal);
    client.on('error', onError);
    client.on('close', onClose);
    client.on('reconnecting', onReconnecting);

    // The 'connecting' status emit lives in start(), not here: this method
    // also serves prewarm, and a prewarm-owned connect must neither flash
    // the overlay nor swallow the transition a joining dictation expects.

    try {
      await client.connect();
    } catch (err) {
      // Connect failed (handshake error, session.update rejected, ready
      // watchdog). Detach our handlers and dispose so nothing lingers on
      // the dead client's emitter.
      this.detachClientListeners(client);
      try {
        client.dispose();
      } catch {
        /* ignore */
      }
      throw err;
    }
    if (this.disposed) {
      // dispose() ran while the connect was in flight — this client was
      // never published to `this.client`, so without this check its live
      // WS would be orphaned (connected, unreferenced, unkillable).
      this.detachClientListeners(client);
      try {
        client.dispose();
      } catch {
        /* ignore */
      }
      throw new Error('orchestrator disposed during connect');
    }
    const chunkListener = (chunk: ChunkLike): void => {
      // Prefer the binary path; fall back to base64 for legacy/test paths.
      if ('data' in chunk && chunk.data) client.appendAudio(chunk.data as Buffer);
      else if ('base64' in chunk && chunk.base64) client.appendAudio(chunk.base64);
    };
    this.clientChunkListener = chunkListener;
    this.audio.setChunkListener(chunkListener);
    this.client = client;
    return client;
  }
}

function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * True when the error originates from the no-API-key branch inside
 * ensureConnected. Used by prewarmConnection to surface 'unavailable'
 * (setup needed) instead of leaving the tray on its previous status.
 */
function isMissingApiKeyError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  return err.message === 'OpenAI API key is not set';
}
