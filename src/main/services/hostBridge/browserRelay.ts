import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocketServer, type WebSocket } from 'ws';
import { CdpMux, type CdpClient } from './cdpMux';
import type { CdpClientRole, SitePolicy } from './cdpPolicy';
import { ChromePipe, type ChromeLaunchConfig } from './chromePipe';
import { applyProfilePrefs } from './chromeProfilePrefs';
import { APP_NAME } from '../../../shared/buildIdentity';
import { errorText } from '../../../shared/utils/errorText';

/**
 * The browser half of the bridge (ADR 0027 §4–6): Boundary's Chrome on a debugging pipe, shared
 * between Hermes's CDP clients through the multiplexer. Runs in the bridge utilityProcess; the
 * listener's token, Origin and Host checks run before anything here.
 *
 * Chrome starts on the first connection (or when the user opens it to sign in) and stays open
 * until the bridge stops, so logins and open tabs carry across agent sessions.
 *
 * When Chrome quits without Boundary closing it, the person quit it (or it crashed). Hermes's CDP
 * supervisor outlives the turn and reconnects as soon as its socket drops, which would start
 * Chrome again within seconds. So after such an exit the agent's connections are refused until
 * the person sends a chat message or opens the browser themself. The supervisor stops after five
 * failed reconnects (`MAX_POST_ATTACH_RECONNECT_FAILURES` in Hermes's `tools/browser_supervisor.py`).
 */

export interface BrowserRelayConfig {
  /** The user turned "Hermes uses Boundary's browser" on. */
  enabled: boolean;
  /** `null` when Google Chrome isn't installed. */
  chrome: ChromeLaunchConfig | null;
  policy: SitePolicy;
}

const START_TIMEOUT_MS = 15_000;

export class BrowserRelay {
  private pipe: ChromePipe | null = null;
  private mux: CdpMux | null = null;
  private starting: Promise<CdpMux> | null = null;
  /** Chrome exited without Boundary closing it, and nothing has allowed it to start again since. */
  private quitOutsideBoundary = false;
  private readonly wss = new WebSocketServer({ noServer: true, perMessageDeflate: false });

  constructor(
    private config: BrowserRelayConfig,
    private readonly log: (message: string, data?: Record<string, unknown>) => void
  ) {}

  configure(config: BrowserRelayConfig): void {
    const wasEnabled = this.config.enabled;
    this.config = config;
    if (wasEnabled && !config.enabled && this.mux) {
      // Turned off: disconnect Hermes now. Chrome stays open with the user's tabs.
      this.mux.chromeClosed();
      this.mux = this.pipe ? this.newMux(this.pipe) : null;
      void this.mux?.start();
    }
  }

  /** Why Hermes can't use the browser right now, or `null`. */
  unavailableReason(): string | null {
    if (!this.config.enabled) return `${APP_NAME}'s browser is turned off. Turn it on in ${APP_NAME}'s Settings.`;
    if (!this.config.chrome) return `${APP_NAME}'s browser needs Google Chrome, and it isn't installed.`;
    return null;
  }

  status(): { running: boolean; clients: number } {
    return { running: Boolean(this.pipe?.running), clients: this.mux?.clientCount ?? 0 };
  }

  /**
   * Accept an authenticated WebSocket upgrade and attach it to Chrome. The credential client only
   * writes into a page the agent already opened, so it never starts Chrome.
   */
  async handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer, role: CdpClientRole = 'agent'): Promise<void> {
    if (role === 'credentials' && !(this.mux && this.pipe?.running)) {
      throw new Error(`${APP_NAME}'s browser isn't open, so there is no page to fill.`);
    }
    if (this.quitOutsideBoundary && !this.pipe?.running) {
      throw new Error(
        `${APP_NAME}'s browser was closed. It opens again when the person sends a message or opens it from ${APP_NAME}'s Settings.`
      );
    }
    const mux = await this.ensureChrome();
    this.wss.handleUpgrade(req, socket, head, (ws: WebSocket) => {
      const client: CdpClient = {
        send: (message) => {
          if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(message));
        },
        close: () => ws.close(),
      };
      mux.addClient(client, role);
      ws.on('message', (data) => mux.handleClientMessage(client, data.toString()));
      ws.on('close', () => mux.removeClient(client));
      ws.on('error', () => ws.close());
    });
  }

  /** Start Chrome if needed and show a window, so the user can sign in to sites. */
  async open(): Promise<void> {
    if (!this.config.chrome) throw new Error(`${APP_NAME}'s browser needs Google Chrome, and it isn't installed.`);
    const alreadyRunning = Boolean(this.pipe?.running);
    this.quitOutsideBoundary = false;
    await this.ensureChrome(true);
    if (alreadyRunning) this.pipe?.send({ id: 2_100_000_001, method: 'Target.createTarget', params: { url: 'about:blank', newWindow: true } });
  }

  /** A new turn from the person: the agent may start Chrome again. */
  allowRelaunch(): void {
    if (this.quitOutsideBoundary) this.log('chrome relaunch allowed', {});
    this.quitOutsideBoundary = false;
  }

  async close(): Promise<void> {
    const pipe = this.pipe;
    this.mux?.chromeClosed();
    this.pipe = null;
    this.mux = null;
    this.starting = null;
    await pipe?.close();
    this.wss.close();
  }

  private newMux(pipe: ChromePipe): CdpMux {
    return new CdpMux({ sendToChrome: (message) => pipe.send(message), policy: () => this.config.policy, log: this.log });
  }

  private ensureChrome(evenIfDisabled = false): Promise<CdpMux> {
    if (this.mux && this.pipe?.running) return Promise.resolve(this.mux);
    if (this.starting) return this.starting;
    const reason = evenIfDisabled ? null : this.unavailableReason();
    const chrome = this.config.chrome;
    if (reason || !chrome) return Promise.reject(new Error(reason ?? 'Google Chrome is not installed.'));

    this.starting = (async () => {
      try {
        const prefs = applyProfilePrefs(chrome.profileDir);
        if (prefs !== 'unchanged') this.log('chrome profile prefs', { result: prefs });
      } catch (err) {
        this.log('chrome profile prefs failed', { error: errorText(err) });
      }
      let mux: CdpMux | null = null;
      const pipe = ChromePipe.launch(
        chrome,
        (message) => mux?.handleChromeMessage(message),
        (code) => {
          this.log('chrome exited', { code });
          mux?.chromeClosed();
          if (this.pipe === pipe) {
            // close() clears this.pipe before stopping Chrome, so this exit wasn't Boundary's.
            this.pipe = null;
            this.mux = null;
            this.quitOutsideBoundary = true;
          }
        }
      );
      mux = this.newMux(pipe);
      const started = await Promise.race([
        mux.start().then(() => true),
        new Promise<false>((resolve) => setTimeout(() => resolve(false), START_TIMEOUT_MS)),
      ]);
      if (!started || !pipe.running) {
        await pipe.close();
        throw new Error(
          `${APP_NAME}'s browser didn't start. If a Chrome window from an earlier ${APP_NAME} session is still open, quit it and try again.`
        );
      }
      this.pipe = pipe;
      this.mux = mux;
      this.log('chrome started', {});
      return mux;
    })().finally(() => {
      this.starting = null;
    });
    return this.starting;
  }
}
