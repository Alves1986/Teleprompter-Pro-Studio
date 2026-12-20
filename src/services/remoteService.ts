export interface RemoteSyncState {
  isPlaying: boolean;
  speed: number;
  fontSize: number;
  progressPercent: number;
  scriptTitle: string;
  wordCount?: number;
  cuePoints?: string[];
  activeCue?: string;
  inEditor?: boolean;
  estimatedRemaining?: number;
}

export interface RemoteCommand {
  cmdId?: string;
  id?: number | string;
  action: string;
  payload?: any;
  timestamp?: number;
}

export type ConnectionMode = 'websocket' | 'broadcast' | 'polling' | 'disconnected';
export type SignalQuality = 'excellent' | 'good' | 'fair' | 'poor';

export interface RemoteStatus {
  isConnected: boolean;
  mode: ConnectionMode;
  controllersCount: number;
  hasHost: boolean;
  room: string;
  latencyMs?: number;
  signalQuality?: SignalQuality;
}

type StateCallback = (state: Partial<RemoteSyncState>) => void;
type CommandCallback = (action: string, payload?: any) => void;
type StatusCallback = (status: RemoteStatus) => void;

/**
 * Código de sala novo: 6 caracteres sem ambiguidade (sem 0/O, 1/I/L),
 * ~887 milhões de combinações — o formato antigo STUDIO-XXXX tinha só 9 mil
 * e qualquer pessoa podia adivinhar/brute-force e controlar o teleprompter.
 */
export function generateRoomCode(): string {
  const alphabet = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
  let code = '';
  const buf = new Uint32Array(6);
  if (typeof crypto !== 'undefined' && crypto.getRandomValues) {
    crypto.getRandomValues(buf);
    for (let i = 0; i < 6; i++) code += alphabet[buf[i] % alphabet.length];
  } else {
    for (let i = 0; i < 6; i++) code += alphabet[Math.floor(Math.random() * alphabet.length)];
  }
  return `STUDIO-${code}`;
}

/**
 * Extracts and cleans a room code from a scanned string or URL.
 * Handles:
 * - Full URLs with ?remote=XYZ or &remote=XYZ
 * - URLs with #remote=XYZ
 * - Raw codes like "STUDIO-1234" or "studio1"
 */
export function extractRoomCode(raw: string): string {
  if (!raw) return '';
  const trimmed = raw.trim();

  try {
    // Check if it's a valid URL
    if (trimmed.startsWith('http://') || trimmed.startsWith('https://') || trimmed.includes('?')) {
      const url = new URL(trimmed.startsWith('http') ? trimmed : `https://dummy.com/${trimmed}`);
      const paramCode = url.searchParams.get('remote') || url.searchParams.get('room') || url.searchParams.get('code');
      if (paramCode) {
        return paramCode.trim().toUpperCase();
      }

      // Check hash fragment (e.g. #remote=STUDIO-1)
      if (url.hash) {
        const hashParams = new URLSearchParams(url.hash.replace(/^#/, ''));
        const hashRem = hashParams.get('remote') || hashParams.get('room');
        if (hashRem) return hashRem.trim().toUpperCase();
      }
    }
  } catch {}

  // Check key=value pattern if plain string
  const match = trimmed.match(/remote=([a-zA-Z0-9_-]+)/i);
  if (match && match[1]) {
    return match[1].trim().toUpperCase();
  }

  // URL sem parâmetro de sala não é código (QR de outro site não pareia)
  if (/^https?:\/\//i.test(trimmed)) return '';

  // Otherwise return alphanumeric + hyphen sanitized string (max 24 chars)
  const sanitized = trimmed.replace(/[^a-zA-Z0-9_-]/g, '').toUpperCase().slice(0, 24);
  return sanitized;
}

export class RemoteClient {
  public readonly clientId: string;
  private room: string;
  private role: 'host' | 'controller';
  private ws: WebSocket | null = null;
  private broadcastChannel: BroadcastChannel | null = null;
  private pollInterval: any = null;
  private reconnectTimeout: any = null;
  private heartbeatInterval: any = null;
  private peerPingInterval: any = null;
  private currentLatency = 0;
  private lastCommandId = 0;
  private isDestroyed = false;
  private pendingWsMessages: { data: any; queuedAt: number }[] = [];
  private lastStateTimestamp = 0;
  private lastPingId = '';
  private lastSyncedState: Partial<RemoteSyncState> | null = null;
  private storageHandler: ((e: StorageEvent) => void) | null = null;
  private reconnectAttempts = 0;
  private pollInFlight = false;
  private httpJoined = false;
  private lastSyncSentAt = 0;
  private syncFlushTimeout: any = null;
  private pendingSyncState: Partial<RemoteSyncState> | null = null;

  // Deduplication set to avoid processing the exact same command twice (e.g. via WS and HTTP fallback)
  private processedCmdIds = new Set<string>();

  private onStateCb?: StateCallback;
  private onCommandCb?: CommandCallback;
  private onStatusCb?: StatusCallback;

  private currentStatus: RemoteStatus = {
    isConnected: false,
    mode: 'disconnected',
    controllersCount: 0,
    hasHost: false,
    room: '',
    latencyMs: undefined,
    signalQuality: undefined
  };

  constructor(
    room: string, 
    role: 'host' | 'controller',
    callbacks: {
      onState?: StateCallback;
      onCommand?: CommandCallback;
      onStatus?: StatusCallback;
    }
  ) {
    this.clientId = `client_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`;
    this.room = extractRoomCode(room || '') || generateRoomCode();
    this.role = role;
    this.onStateCb = callbacks.onState;
    this.onCommandCb = callbacks.onCommand;
    this.onStatusCb = callbacks.onStatus;

    this.currentStatus.room = this.room;
    this.init();
  }

  // Estado vindo da rede é dado não confiável: coage tipos e ignora
  // estado mais velho que o último aplicado (poll fora de ordem).
  private applyRemoteState(raw: any) {
    if (!raw || typeof raw !== 'object') return;
    const ts = typeof raw.timestamp === 'number' ? raw.timestamp : 0;
    if (ts > 0 && ts < this.lastStateTimestamp) return;
    if (ts > 0) this.lastStateTimestamp = ts;
    const num = (v: any) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
    this.updateStatus({ isConnected: true, hasHost: true });
    this.onStateCb?.({
      isPlaying: typeof raw.isPlaying === 'boolean' ? raw.isPlaying : undefined,
      speed: num(raw.speed),
      fontSize: num(raw.fontSize),
      progressPercent: num(raw.progressPercent),
      scriptTitle: typeof raw.scriptTitle === 'string' ? raw.scriptTitle.slice(0, 200) : undefined,
      wordCount: num(raw.wordCount),
      inEditor: typeof raw.inEditor === 'boolean' ? raw.inEditor : undefined,
      estimatedRemaining: num(raw.estimatedRemaining)
    } as Partial<RemoteSyncState>);
  }

  private updateStatus(patch: Partial<RemoteStatus>) {
    this.currentStatus = { ...this.currentStatus, ...patch };
    this.onStatusCb?.(this.currentStatus);
  }

  private updateLatency(rtt: number) {
    if (rtt <= 0) return;
    // Exponential smoothing (alpha = 0.4)
    this.currentLatency = this.currentLatency > 0 
      ? Math.round(this.currentLatency * 0.6 + rtt * 0.4) 
      : rtt;

    let signalQuality: SignalQuality = 'excellent';
    if (this.currentLatency <= 55) {
      signalQuality = 'excellent';
    } else if (this.currentLatency <= 125) {
      signalQuality = 'good';
    } else if (this.currentLatency <= 250) {
      signalQuality = 'fair';
    } else {
      signalQuality = 'poor';
    }

    this.updateStatus({
      latencyMs: this.currentLatency,
      signalQuality
    });
  }

  private init() {
    this.initBroadcastChannel();
    this.initStorageListener();
    this.connectWebSocket();
    this.startHttpPolling();
  }

  /**
   * BroadcastChannel for instant 0ms cross-tab sync in the same browser
   */
  private initBroadcastChannel() {
    if (typeof window !== 'undefined' && 'BroadcastChannel' in window) {
      try {
        this.broadcastChannel = new BroadcastChannel(`tp_bus_${this.room}`);
        this.broadcastChannel.onmessage = (event) => {
          const data = event.data;
          if (!data || typeof data !== 'object') return;

          if (data.type === 'sync_state' && this.role === 'controller') {
            this.applyRemoteState(data);
          } else if (data.type === 'command' && (this.role === 'host' || data.action === 'test_signal')) {
            const cmdId = data.cmdId || `${data.action}_${data.timestamp}`;
            if (this.shouldProcessCommand(cmdId)) {
              this.updateStatus({ isConnected: true, controllersCount: Math.max(1, this.currentStatus.controllersCount) });
              const action = data.action;
              const payload = data.payload !== undefined ? data.payload : data;
              this.onCommandCb?.(action, payload);
            }
          } else if (data.type === 'join') {
            if (data.role === 'controller' && this.role === 'host') {
              this.updateStatus({ controllersCount: Math.max(1, this.currentStatus.controllersCount + 1) });
            }
          } else if (data.type === 'peer_ping' && data.fromRole && data.fromRole !== this.role) {
            this.broadcastChannel?.postMessage({
              type: 'peer_pong',
              sendTime: data.sendTime,
              senderId: this.clientId
            });
          } else if (data.type === 'peer_pong') {
            if (data.sendTime) {
              const rtt = Math.max(1, Date.now() - data.sendTime);
              this.updateLatency(rtt);
            }
          }
        };

        this.broadcastChannel.postMessage({
          type: 'join',
          room: this.room,
          role: this.role,
          clientId: this.clientId
        });
      } catch (e) {
        console.warn('BroadcastChannel error:', e);
      }
    }
  }

  /**
   * Deduplicates commands arriving via multiple transports
   */
  private shouldProcessCommand(cmdId: string): boolean {
    if (!cmdId) return true;
    if (this.processedCmdIds.has(cmdId)) {
      return false;
    }
    this.processedCmdIds.add(cmdId);
    // Auto-prune old command IDs after 8 seconds
    setTimeout(() => {
      this.processedCmdIds.delete(cmdId);
    }, 8000);
    return true;
  }

  /**
   * LocalStorage event listener as secondary local fallback
   */
  private initStorageListener() {
    if (typeof window === 'undefined') return;

    this.storageHandler = (e) => {
      if (this.isDestroyed) return;
      if (e.key === `tp_cmd_${this.room}` && e.newValue) {
        try {
          const cmd = JSON.parse(e.newValue);
          if (this.role !== 'host' && cmd.action !== 'test_signal') return;
          const cmdId = cmd.cmdId || `${cmd.action}_${cmd.timestamp}`;
          if (this.shouldProcessCommand(cmdId)) {
            const payload = cmd.payload !== undefined ? cmd.payload : cmd;
            this.onCommandCb?.(cmd.action, payload);
          }
        } catch {}
      } else if (e.key === `tp_state_${this.room}` && this.role === 'controller' && e.newValue) {
        try {
          this.applyRemoteState(JSON.parse(e.newValue));
        } catch {}
      }
    };
    window.addEventListener('storage', this.storageHandler);
  }

  /**
   * Primary WebSocket connection
   */
  private connectWebSocket() {
    if (this.isDestroyed) return;

    if (this.ws) {
      // Zera handlers antes de fechar: o onclose do socket antigo agendava
      // uma reconexão que fechava o socket novo, em loop a cada 2,5s.
      this.ws.onopen = null;
      this.ws.onmessage = null;
      this.ws.onclose = null;
      this.ws.onerror = null;
      try {
        this.ws.close();
      } catch {}
      this.ws = null;
    }
    if (this.reconnectTimeout) {
      clearTimeout(this.reconnectTimeout);
      this.reconnectTimeout = null;
    }

    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const wsUrl = `${protocol}//${window.location.host}/ws-remote`;

    try {
      this.ws = new WebSocket(wsUrl);

      const socket = this.ws;
      this.ws.onopen = () => {
        if (this.isDestroyed || this.ws !== socket) return;
        this.reconnectAttempts = 0;
        this.updateStatus({ isConnected: true, mode: 'websocket' });

        this.sendWs({
          type: 'join',
          room: this.room,
          role: this.role,
          clientId: this.clientId
        });

        // Flush da fila, descartando comando velho (>10s já foi via HTTP)
        while (this.pendingWsMessages.length > 0) {
          const item = this.pendingWsMessages.shift();
          if (item && Date.now() - item.queuedAt < 10_000) this.sendWs(item.data);
        }

        // If host, immediately push latest known state
        if (this.role === 'host' && this.lastSyncedState) {
          this.syncState(this.lastSyncedState);
        }

        // If controller, immediately request state from host
        if (this.role === 'controller') {
          this.sendCommand('request_sync');
        }

        // 2.5s ping-pong heartbeat and active latency tracking
        if (this.heartbeatInterval) clearInterval(this.heartbeatInterval);
        this.heartbeatInterval = setInterval(() => {
          if (this.ws && this.ws.readyState === WebSocket.OPEN) {
            this.lastPingId = `ping_${Date.now()}`;
            this.sendWs({ type: 'ping', clientId: this.clientId, pingId: this.lastPingId, sendTime: Date.now() });
          }
        }, 2500);

        // Periodic peer ping between host and controllers for true device-to-device latency
        if (this.peerPingInterval) clearInterval(this.peerPingInterval);
        this.peerPingInterval = setInterval(() => {
          if (this.role === 'host' && this.ws && this.ws.readyState === WebSocket.OPEN && this.currentStatus.controllersCount > 0) {
            this.sendWs({
              type: 'peer_ping',
              sendTime: Date.now(),
              from: this.clientId,
              fromRole: this.role
            });
          }
        }, 2500);
      };

      this.ws.onmessage = (event) => {
        if (this.isDestroyed || this.ws !== socket) return;
        try {
          const msg = JSON.parse(event.data);
          if (msg.type === 'pong') {
            if (msg.sendTime && (!msg.pingId || msg.pingId === this.lastPingId)) {
              const rtt = Math.max(1, Math.min(10_000, Date.now() - msg.sendTime));
              this.updateLatency(rtt);
            }
            return;
          }

          if (msg.type === 'peer_ping') {
            if (!msg.fromRole || msg.fromRole !== this.role) {
              this.sendWs({
                type: 'peer_pong',
                sendTime: msg.sendTime,
                from: this.clientId
              });
            }
            return;
          }

          if (msg.type === 'peer_pong') {
            if (msg.sendTime) {
              const rtt = Math.max(1, Date.now() - msg.sendTime);
              this.updateLatency(rtt);
            }
            return;
          }

          if (msg.type === 'room_status') {
            this.updateStatus({
              controllersCount: msg.controllersCount ?? this.currentStatus.controllersCount,
              hasHost: msg.hasHost ?? this.currentStatus.hasHost
            });
          } else if (msg.type === 'sync_state') {
            if (this.role === 'controller') {
              this.updateStatus({ isConnected: true, hasHost: true });
              this.onStateCb?.(msg);
            }
          } else if (msg.type === 'command') {
            if (this.role === 'host' || msg.action === 'test_signal') {
              const cmdId = msg.cmdId || `${msg.action}_${msg.timestamp}`;
              if (this.shouldProcessCommand(cmdId)) {
                const action = msg.action;
                const payload = msg.payload !== undefined ? msg.payload : msg;
                this.onCommandCb?.(action, payload);
              }
            }
          } else if (msg.type === 'request_sync') {
            if (this.role === 'host') {
              this.onCommandCb?.('request_sync', {});
            }
          }
        } catch (err) {
          console.warn('Remote ws parse error:', err);
        }
      };

      this.ws.onclose = () => {
        if (this.isDestroyed || this.ws !== socket) return;
        this.ws = null;
        if (this.currentStatus.mode === 'websocket') {
          this.updateStatus({ mode: 'polling', isConnected: false });
        }
        if (this.heartbeatInterval) clearInterval(this.heartbeatInterval);
        if (this.peerPingInterval) clearInterval(this.peerPingInterval);

        // Backoff exponencial com jitter (2,5s -> 30s): servidor fora do ar
        // não vira martelada de reconexões.
        this.reconnectAttempts++;
        const base = Math.min(30000, 2500 * Math.pow(2, this.reconnectAttempts - 1));
        const delay = base + Math.random() * 1000;
        clearTimeout(this.reconnectTimeout);
        this.reconnectTimeout = setTimeout(() => {
          this.connectWebSocket();
        }, delay);
      };

      this.ws.onerror = () => {
        if (this.currentStatus.mode === 'websocket') {
          this.updateStatus({ mode: 'polling' });
        }
      };
    } catch (e) {
      console.warn('WebSocket init exception:', e);
      this.updateStatus({ mode: 'polling' });
    }
  }

  /**
   * HTTP REST fallback polling for 100% reliable continuous connection
   */
  private startHttpPolling() {
    this.httpRegisterJoin();

    if (this.pollInterval) clearInterval(this.pollInterval);
    this.pollInterval = setInterval(async () => {
      if (this.isDestroyed) return;
      await this.httpPoll();
    }, 1500);
  }

  private async httpRegisterJoin() {
    try {
      const res = await fetch('/api/remote/join', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          room: this.room,
          role: this.role,
          clientId: this.clientId
        })
      });
      if (res.ok) {
        const data = await res.json();
        this.httpJoined = true;
        // Host novo não executa comandos antigos da fila: parte do último id
        if (this.role === 'host' && typeof data.lastCommandId === 'number' && this.lastCommandId === 0) {
          this.lastCommandId = data.lastCommandId;
        }
        this.updateStatus({
          isConnected: true,
          mode: this.ws && this.ws.readyState === WebSocket.OPEN ? 'websocket' : 'polling',
          controllersCount: data.controllersCount ?? this.currentStatus.controllersCount,
          hasHost: data.hasHost ?? this.currentStatus.hasHost
        });
        if (data.state && this.role === 'controller') {
          this.applyRemoteState(data.state);
        }
      }
    } catch {}
  }

  private async httpPoll() {
    if (this.pollInFlight) return;
    if (this.role === 'host' && !this.httpJoined) {
      await this.httpRegisterJoin();
      if (!this.httpJoined) return;
    }
    this.pollInFlight = true;
    try {
      const startTime = Date.now();
      const url = `/api/remote/poll?room=${encodeURIComponent(this.room)}&role=${this.role}&clientId=${encodeURIComponent(this.clientId)}&since=${this.lastCommandId}`;
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 4000);
      let res: Response;
      try {
        res = await fetch(url, { signal: controller.signal });
      } finally {
        clearTimeout(timeout);
      }
      if (res.ok) {
        const rtt = Math.max(1, Date.now() - startTime);
        if (this.currentStatus.mode === 'polling') {
          this.updateLatency(rtt);
        }

        const data = await res.json();
        this.updateStatus({
          isConnected: true,
          mode: this.ws && this.ws.readyState === WebSocket.OPEN ? 'websocket' : 'polling',
          controllersCount: data.controllersCount ?? this.currentStatus.controllersCount,
          hasHost: data.hasHost ?? this.currentStatus.hasHost
        });

        if (this.role === 'controller' && data.state) {
          this.applyRemoteState(data.state);
        }

        if (this.role === 'host' && Array.isArray(data.commands)) {
          for (const cmd of data.commands) {
            if (typeof cmd.id === 'number' && cmd.id > this.lastCommandId) {
              this.lastCommandId = cmd.id;
            }
            const cmdId = cmd.cmdId || `${cmd.action}_${cmd.timestamp || cmd.id}`;
            if (this.shouldProcessCommand(cmdId)) {
              const payload = cmd.payload !== undefined ? cmd.payload : cmd;
              this.onCommandCb?.(cmd.action, payload);
            }
          }
        }
      }
    } catch {} finally {
      this.pollInFlight = false;
    }
  }

  private sendWs(data: any): boolean {
    if (this.ws) {
      if (this.ws.readyState === WebSocket.OPEN) {
        try {
          this.ws.send(JSON.stringify(data));
          return true;
        } catch {
          return false;
        }
      } else if (this.ws.readyState === WebSocket.CONNECTING) {
        if (this.pendingWsMessages.length < 40) {
          this.pendingWsMessages.push({ data, queuedAt: Date.now() });
          return true;
        }
        return false; // fila cheia: não finge que enviou via WS
      }
    }
    return false;
  }

  /**
   * Send a command (called by controller)
   * With unique cmdId to prevent double-execution across transports
   */
  public sendCommand(action: string, payload: any = {}) {
    const cmdId = `cmd_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
    const message = {
      ...(payload && typeof payload === 'object' ? payload : {}),
      type: 'command',
      cmdId,
      action,
      payload,
      clientId: this.clientId,
      room: this.room,
      timestamp: Date.now()
    };

    // 1. Send via WebSocket if open or queue if connecting
    const wsSent = this.sendWs(message);

    // 2. Broadcast via BroadcastChannel locally for other open tabs
    if (this.broadcastChannel) {
      try {
        this.broadcastChannel.postMessage(message);
      } catch {}
    }

    // 3. Save to localStorage for cross-tab event fallback
    try {
      localStorage.setItem(`tp_cmd_${this.room}`, JSON.stringify(message));
    } catch {}

    // 4. Send via HTTP REST only if WebSocket is not open or as queue fallback
    // Always store on server for polling hosts, but mark wsSent so server doesn't duplicate
    fetch('/api/remote/command', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        room: this.room,
        role: this.role,
        action,
        payload,
        cmdId,
        clientId: this.clientId,
        alreadySentViaWs: wsSent
      })
    }).catch(() => {});
  }

  /**
   * Broadcast state (called by host)
   */
  public syncState(state: Partial<RemoteSyncState>) {
    this.lastSyncedState = { ...this.lastSyncedState, ...state };
    this.pendingSyncState = { ...this.pendingSyncState, ...state };

    const now = Date.now();
    const elapsed = now - this.lastSyncSentAt;
    if (elapsed >= 200) {
      this.flushSyncState();
    } else if (!this.syncFlushTimeout) {
      this.syncFlushTimeout = setTimeout(() => {
        this.syncFlushTimeout = null;
        this.flushSyncState();
      }, 200 - elapsed);
    }
  }

  private flushSyncState() {
    if (!this.pendingSyncState || this.isDestroyed) return;
    const state = this.pendingSyncState;
    this.pendingSyncState = null;
    this.lastSyncSentAt = Date.now();
    const message = {
      type: 'sync_state',
      clientId: this.clientId,
      room: this.room,
      ...state,
      timestamp: Date.now()
    };

    // 1. Send via WebSocket
    this.sendWs(message);

    // 2. Send via BroadcastChannel
    if (this.broadcastChannel) {
      try {
        this.broadcastChannel.postMessage(message);
      } catch {}
    }

    // 3. Save to localStorage
    try {
      localStorage.setItem(`tp_state_${this.room}`, JSON.stringify(message));
    } catch {}

    // 4. Sync to HTTP server state cache
    fetch('/api/remote/sync', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        room: this.room,
        clientId: this.clientId,
        state: message
      })
    }).catch(() => {});
  }

  public changeRoom(newRoom: string) {
    this.pendingWsMessages = [];
    this.lastStateTimestamp = 0;
    const cleanRoom = extractRoomCode(newRoom || '') || generateRoomCode();
    this.room = cleanRoom;
    this.currentStatus.room = this.room;
    // lastCommandId é global no servidor: manter evita replay da fila

    if (this.broadcastChannel) {
      try {
        this.broadcastChannel.close();
      } catch {}
      this.initBroadcastChannel();
    }

    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.sendWs({
        type: 'join',
        room: this.room,
        role: this.role,
        clientId: this.clientId
      });
      if (this.role === 'controller') {
        this.sendCommand('request_sync');
      } else if (this.role === 'host' && this.lastSyncedState) {
        this.syncState(this.lastSyncedState);
      }
    } else {
      this.connectWebSocket();
    }

    this.httpRegisterJoin();
  }

  public forceReconnect() {
    this.reconnectAttempts = 0;
    this.connectWebSocket();
    this.httpRegisterJoin();
    if (this.role === 'controller') {
      this.sendCommand('request_sync');
    } else if (this.role === 'host' && this.lastSyncedState) {
      this.syncState(this.lastSyncedState);
    }
  }

  public destroy() {
    this.isDestroyed = true;
    if (this.ws) {
      // Zera handlers antes de fechar: o onclose do socket antigo agendava
      // uma reconexão que fechava o socket novo, em loop a cada 2,5s.
      this.ws.onopen = null;
      this.ws.onmessage = null;
      this.ws.onclose = null;
      this.ws.onerror = null;
      try {
        this.ws.close();
      } catch {}
      this.ws = null;
    }
    if (this.reconnectTimeout) {
      clearTimeout(this.reconnectTimeout);
      this.reconnectTimeout = null;
    }
    if (this.broadcastChannel) {
      try {
        this.broadcastChannel.close();
      } catch {}
      this.broadcastChannel = null;
    }
    if (this.pollInterval) clearInterval(this.pollInterval);
    if (this.reconnectTimeout) clearTimeout(this.reconnectTimeout);
    if (this.heartbeatInterval) clearInterval(this.heartbeatInterval);
    if (this.peerPingInterval) clearInterval(this.peerPingInterval);
  }
}
