import { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import { PrompterConfig, AppTheme, SavedScript, Bookmark, ConnectedMobileDevice } from '../types';
import ControlsHud from './ControlsHud';
import CountdownOverlay from './CountdownOverlay';
import EscaletaDrawer from './EscaletaDrawer';
import CameraRecorder from './CameraRecorder';
import VoiceFollowTracker from './VoiceFollowTracker';
import RemotePairModal from './RemotePairModal';
import ShortcutsModal, { DEFAULT_KEY_BINDINGS } from './ShortcutsModal';
import BluetoothVerifierModal from './BluetoothVerifierModal';
import { Pause, Play, Smartphone, ListOrdered, Clock, Download, X, ArrowLeft } from 'lucide-react';
import { parseScriptBlocks, formatTime, tokenizeScript, normalizeVoiceText } from '../utils';
import { useOrientation } from '../hooks/useOrientation';
import { usePWAInstall } from '../hooks/usePWAInstall';
import InstallGuideModal from './InstallGuideModal';
import RemoteLatencyIndicator from './RemoteLatencyIndicator';
import { RemoteClient, RemoteStatus, generateRoomCode } from '../services/remoteService';

interface Props {
  script: SavedScript;
  config: PrompterConfig;
  onUpdateConfig: (cfg: Partial<PrompterConfig>) => void;
  onClose: () => void;
  roomCode?: string;
  onChangeRoomCode?: (code: string) => void;
  autoPlay?: boolean;
}

export default function PrompterView({ 
  script, 
  config, 
  onUpdateConfig, 
  onClose,
  roomCode: propRoomCode,
  onChangeRoomCode,
  autoPlay = false
}: Props) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const [isPlaying, setIsPlaying] = useState(false);
  const [progress, setProgress] = useState(0);
  const [estimatedRemainingSeconds, setEstimatedRemainingSeconds] = useState(0);
  const [, setBookmarks] = useState<Bookmark[]>([]);
  const requestRef = useRef<number | undefined>(undefined);
  const lastTimeRef = useRef<number | undefined>(undefined);

  // Up-to-date refs to eliminate stale closures in WebSocket event handlers
  const isPlayingRef = useRef(isPlaying);
  isPlayingRef.current = isPlaying;

  const configRef = useRef(config);
  configRef.current = config;

  const onUpdateConfigRef = useRef(onUpdateConfig);
  onUpdateConfigRef.current = onUpdateConfig;

  const progressRef = useRef(progress);
  progressRef.current = progress;

  const remainingRef = useRef(estimatedRemainingSeconds);
  remainingRef.current = estimatedRemainingSeconds;

  // Advanced Studio State
  const [showCountdown, setShowCountdown] = useState(false);
  const [isEscaletaOpen, setIsEscaletaOpen] = useState(false);
  const [isRemoteModalOpen, setIsRemoteModalOpen] = useState(false);
  const [isShortcutsModalOpen, setIsShortcutsModalOpen] = useState(false);
  const [isBluetoothVerifierOpen, setIsBluetoothVerifierOpen] = useState(false);
  const [connectedMobileDevices, setConnectedMobileDevices] = useState<ConnectedMobileDevice[]>([]);
  const [isCameraActive, setIsCameraActive] = useState(config.cameraEnabled || false);
  const [cameraOpacity, setCameraOpacity] = useState(config.cameraOpacity || 35);
  const [isCameraRecording, setIsCameraRecording] = useState(false);
  const [isVoiceFollowActive, setIsVoiceFollowActive] = useState(config.voiceFollowEnabled || false);
  const [activeLineIndex, setActiveLineIndex] = useState(0);
  const [activeWordIndex, setActiveWordIndex] = useState(0);
  const [activeTrecho, setActiveTrecho] = useState<{ startIdx: number; endIdx: number }>({ startIdx: 0, endIdx: 0 });
  const [isVoiceSpeakingState, setIsVoiceSpeakingState] = useState(false);

  // Parse tokenized script with word tokens and line structures
  const tokenized = useMemo(() => tokenizeScript(script.content), [script.content]);

  const isVoiceFollowActiveRef = useRef(isVoiceFollowActive);
  isVoiceFollowActiveRef.current = isVoiceFollowActive;
  const isCameraActiveRef = useRef(isCameraActive);
  isCameraActiveRef.current = isCameraActive;
  const scriptTitleRef = useRef(script.title);
  scriptTitleRef.current = script.title;
  const activeLineIndexRef = useRef(activeLineIndex);
  activeLineIndexRef.current = activeLineIndex;
  const programmaticScrollUntilRef = useRef(0);
  const anyModalOpenRef = useRef(false);
  const voiceTargetScrollRef = useRef<number | null>(null);
  const isVoiceSpeakingRef = useRef<boolean>(false);
  const voiceSuspendedRef = useRef<boolean>(false);
  const lastVoiceTimeRef = useRef<number>(0);
  const pwaState = usePWAInstall();
  const [isInstallGuideOpen, setIsInstallGuideOpen] = useState(false);
  const [showTabletTip, setShowTabletTip] = useState(!pwaState.isInstalled && (pwaState.isTablet || pwaState.isMobile));
  anyModalOpenRef.current = isRemoteModalOpen || isShortcutsModalOpen || isBluetoothVerifierOpen || isEscaletaOpen || isInstallGuideOpen;

  // Parse Script Blocks for Escaleta
  const blocks = useMemo(() => parseScriptBlocks(script.content), [script.content]);

  // WebSocket Remote Pairing
  const [internalRoomCode, setInternalRoomCode] = useState<string>(() => {
    if (propRoomCode) return propRoomCode;
    const cached = sessionStorage.getItem('tp_room_code');
    if (cached) return cached;
    const generated = generateRoomCode();
    sessionStorage.setItem('tp_room_code', generated);
    return generated;
  });

  const roomCode = propRoomCode || internalRoomCode;
  const setRoomCode = (newCode: string) => {
    setInternalRoomCode(newCode);
    onChangeRoomCode?.(newCode);
    sessionStorage.setItem('tp_room_code', newCode);
  };
  const [controllersCount, setControllersCount] = useState(0);
  const [remoteStatus, setRemoteStatus] = useState<RemoteStatus | null>(null);
  const remoteClientRef = useRef<RemoteClient | null>(null);

  // Speech cadence tracking refs for real-time speed matching
  const voiceCadenceRatioRef = useRef<number>(1.0);
  const smoothedCadenceRatioRef = useRef<number>(1.0);
  const liveCadenceWpmRef = useRef<number>(130);

  // Real-time automatic screen orientation detection (vertical vs horizontal)
  const orientationInfo = useOrientation();
  const [orientationNotice, setOrientationNotice] = useState<string | null>(null);
  const prevOrientationRef = useRef<string>(orientationInfo.orientation);

  // Screen Orientation Unlocking
  useEffect(() => {
    if (typeof screen !== 'undefined' && screen.orientation && typeof (screen.orientation as any).unlock === 'function') {
      try {
        (screen.orientation as any).unlock();
      } catch {
        // Ignored
      }
    }
  }, []);

  // Automatic real-time orientation movement recognition
  useEffect(() => {
    if (prevOrientationRef.current !== orientationInfo.orientation) {
      prevOrientationRef.current = orientationInfo.orientation;
      const msg = orientationInfo.isLandscape
        ? 'Tela Horizontal (16:9) Detectada • Modo Panorâmico'
        : 'Tela Vertical (9:16) Detectada • Margens e Fonte Adaptadas';
      setOrientationNotice(msg);
      const timer = setTimeout(() => setOrientationNotice(null), 3000);
      return () => clearTimeout(timer);
    }
  }, [orientationInfo.orientation, orientationInfo.isLandscape]);

  // Active orientation resolution: automatically follows sensor unless manually overridden
  const activeOrientation = (config.orientationMode && config.orientationMode !== 'auto')
    ? config.orientationMode
    : orientationInfo.orientation;
  const isLandscape = activeOrientation === 'landscape';
  const isPortrait = !isLandscape;

  // Responsive layout adaptation for vertical vs horizontal screens
  // When in portrait/vertical mode:
  // 1. Text width percentage expands so narrow phone screens or vertical displays don't have squished lines
  // 2. Double column collapses into single column to prevent squeezed unreadable text
  // 3. Font size adapts safely if screen is narrow
  const effectiveWidth = isPortrait ? Math.min(100, Math.max(config.width, 92)) : config.width;
  const effectiveColumnMode = isPortrait ? 'single' : config.columnMode;
  const effectiveFontSize = isPortrait && orientationInfo.width < 600
    ? Math.min(config.fontSize, Math.max(20, Math.round(orientationInfo.width * 0.11)))
    : config.fontSize;

  // Broadcast state to remote controllers
  const syncStateToRemote = useCallback((override?: Partial<{ isPlaying: boolean; speed: number; fontSize: number; progressPercent: number }>) => {
    if (remoteClientRef.current) {
      const dynamicSpeed = override?.speed !== undefined
        ? override.speed
        : (isVoiceFollowActiveRef.current && smoothedCadenceRatioRef.current)
          ? +(configRef.current.speed * smoothedCadenceRatioRef.current).toFixed(1)
          : configRef.current.speed;

      remoteClientRef.current.syncState({
        isPlaying: override?.isPlaying !== undefined ? override.isPlaying : isPlayingRef.current,
        speed: dynamicSpeed,
        fontSize: override?.fontSize !== undefined ? override.fontSize : configRef.current.fontSize,
        progressPercent: override?.progressPercent !== undefined ? override.progressPercent : progressRef.current,
        scriptTitle: scriptTitleRef.current,
        estimatedRemaining: remainingRef.current
      });
    }
  }, []);

  // Handle Play/Pause with optional Countdown
  const triggerTogglePlay = useCallback(() => {
    voiceSuspendedRef.current = false;
    if (isPlayingRef.current) {
      setIsPlaying(false);
      setShowCountdown(false);
      syncStateToRemote({ isPlaying: false });
    } else {
      if (configRef.current.countdownDuration && configRef.current.countdownDuration > 0) {
        setShowCountdown(true);
      } else {
        setIsPlaying(true);
        syncStateToRemote({ isPlaying: true });
      }
    }
  }, [syncStateToRemote]);

  // Remote Commands Dispatcher
  const handleRemoteCommand = useCallback((action: string, payload?: any) => {
    switch (action) {
      case 'toggle_play':
        triggerTogglePlay();
        break;
      case 'play':
        if (!isPlayingRef.current) {
          if (configRef.current.countdownDuration && configRef.current.countdownDuration > 0) {
            setShowCountdown(true);
          } else {
            setIsPlaying(true);
            syncStateToRemote({ isPlaying: true });
          }
        }
        break;
      case 'pause':
        setIsPlaying(false);
        setShowCountdown(false);
        syncStateToRemote({ isPlaying: false });
        break;
      case 'speed_up': {
        const nextSpeed = Math.min(10, +(configRef.current.speed + 0.5).toFixed(1));
        onUpdateConfigRef.current({ speed: nextSpeed });
        syncStateToRemote({ speed: nextSpeed });
        break;
      }
      case 'speed_down': {
        const nextSpeed = Math.max(0.5, +(configRef.current.speed - 0.5).toFixed(1));
        onUpdateConfigRef.current({ speed: nextSpeed });
        syncStateToRemote({ speed: nextSpeed });
        break;
      }
      case 'set_speed': {
        const spd = typeof payload?.speed === 'number' ? payload.speed : Number(payload);
        if (!isNaN(spd)) {
          const valid = Math.min(10, Math.max(0.5, +spd.toFixed(1)));
          onUpdateConfigRef.current({ speed: valid });
          syncStateToRemote({ speed: valid });
        }
        break;
      }
      case 'font_up': {
        const nextFont = Math.min(150, configRef.current.fontSize + 4);
        onUpdateConfigRef.current({ fontSize: nextFont });
        syncStateToRemote({ fontSize: nextFont });
        break;
      }
      case 'font_down': {
        const nextFont = Math.max(20, configRef.current.fontSize - 4);
        onUpdateConfigRef.current({ fontSize: nextFont });
        syncStateToRemote({ fontSize: nextFont });
        break;
      }
      case 'set_font': {
        const fnt = typeof payload?.fontSize === 'number' ? payload.fontSize : Number(payload);
        if (!isNaN(fnt)) {
          const valid = Math.min(150, Math.max(20, Math.round(fnt)));
          onUpdateConfigRef.current({ fontSize: valid });
          syncStateToRemote({ fontSize: valid });
        }
        break;
      }
      case 'restart':
        setIsPlaying(false);
        setShowCountdown(false);
        if (scrollRef.current) scrollRef.current.scrollTop = 0;
        setProgress(0);
        syncStateToRemote({ isPlaying: false, progressPercent: 0 });
        break;
      case 'rewind':
        if (scrollRef.current) {
          const px = Math.max(80, (configRef.current.speed || 2) * 25 * 5);
          scrollRef.current.scrollTop = Math.max(0, scrollRef.current.scrollTop - px);
        }
        break;
      case 'fast_forward':
        if (scrollRef.current) {
          const px = Math.max(80, (configRef.current.speed || 2) * 25 * 5);
          const maxScroll = scrollRef.current.scrollHeight - scrollRef.current.clientHeight;
          scrollRef.current.scrollTop = Math.min(maxScroll, scrollRef.current.scrollTop + px);
        }
        break;
      case 'jump_cue':
        if (typeof payload?.lineIndex === 'number') {
          jumpToLine(payload.lineIndex);
        }
        break;
      case 'toggle_voice': {
        const next = typeof payload?.enabled === 'boolean' ? payload.enabled : !isVoiceFollowActiveRef.current;
        setIsVoiceFollowActive(next);
        onUpdateConfigRef.current({ voiceFollowEnabled: next });
        break;
      }
      case 'toggle_camera': {
        const next = typeof payload?.enabled === 'boolean' ? payload.enabled : !isCameraActiveRef.current;
        setIsCameraActive(next);
        onUpdateConfigRef.current({ cameraEnabled: next });
        break;
      }
      case 'request_sync':
        syncStateToRemote();
        break;
      case 'device_status_update':
        if (payload) {
          setConnectedMobileDevices(prev => {
            const devId = payload.id || 'mobile_device';
            const existing = prev.filter(d => d.id !== devId);
            return [{
              id: devId,
              name: payload.name || 'Celular Remoto',
              deviceType: payload.deviceType || 'mobile',
              os: payload.os || 'Desconhecido',
              browser: payload.browser,
              connectedAt: payload.connectedAt || Date.now(),
              lastSeen: Date.now(),
              bluetoothConnected: Boolean(payload.bluetoothConnected),
              bluetoothDevices: Array.isArray(payload.bluetoothDevices)
                ? payload.bluetoothDevices.filter((d: any) => typeof d === 'string').slice(0, 10)
                : [],
              lastSignal: payload.lastSignal
            }, ...existing];
          });
        }
        break;
    }
  }, [triggerTogglePlay, syncStateToRemote]);

  const handleRemoteCommandRef = useRef(handleRemoteCommand);
  handleRemoteCommandRef.current = handleRemoteCommand;

  // Initialize Robust Multi-Transport Remote Client
  useEffect(() => {
    const client = new RemoteClient(roomCode, 'host', {
      onCommand: (action, payload) => {
        handleRemoteCommandRef.current(action, payload);
      },
      onStatus: (status) => {
        setControllersCount(status.controllersCount);
        setRemoteStatus(status);
      }
    });

    remoteClientRef.current = client;

    // Push state immediately upon connection
    client.syncState({
      isPlaying: isPlayingRef.current,
      speed: configRef.current.speed,
      fontSize: configRef.current.fontSize,
      progressPercent: progressRef.current,
      scriptTitle: scriptTitleRef.current,
      estimatedRemaining: remainingRef.current
    });

    return () => {
      client.destroy();
      remoteClientRef.current = null;
    };
  }, [roomCode]);

  useEffect(() => {
    syncStateToRemote();
  }, [isPlaying, config.speed, config.fontSize, Math.round(progress), syncStateToRemote]);

  // Dispositivo móvel sem sinal há 45s sai da lista
  useEffect(() => {
    const timer = setInterval(() => {
      setConnectedMobileDevices(prev => {
        const fresh = prev.filter(d => Date.now() - d.lastSeen < 45_000);
        return fresh.length === prev.length ? prev : fresh;
      });
    }, 10_000);
    return () => clearInterval(timer);
  }, []);

  // AutoPlay on mount if triggered from remote
  useEffect(() => {
    if (autoPlay) {
      if (config.countdownDuration && config.countdownDuration > 0) {
        setShowCountdown(true);
      } else {
        setIsPlaying(true);
      }
    }
  }, [autoPlay, config.countdownDuration]);

  // Theme styling
  const getThemeClasses = () => {
    switch (config.theme) {
      case AppTheme.STUDIO: return 'bg-[#0A0A0F] text-gray-200';
      case AppTheme.LIGHT: return 'bg-white text-black';
      case AppTheme.CONTRAST: return 'bg-black text-white font-extrabold';
      case AppTheme.DARK:
      default: return 'bg-slate-900 text-white';
    }
  };

  const getTransformClasses = () => {
    const classes = [];
    if (config.mirrorX) classes.push('prompter-mirror-x');
    if (config.mirrorY) classes.push('prompter-mirror-y');
    if (config.mirrorX && config.mirrorY) return 'prompter-mirror-both';
    return classes.join(' ');
  };

  // Calculate precise scrollTop to align any line with the center guide marker
  const getLineScrollPosition = useCallback((lineIdx: number, wordFraction = 0.5): number | null => {
    if (!scrollRef.current) return null;
    const lineEl = document.getElementById(`prompter-line-${lineIdx}`);
    if (!lineEl) {
      const totalLines = script.content.split('\n').length;
      const { scrollHeight, clientHeight } = scrollRef.current;
      const maxScroll = Math.max(1, scrollHeight - clientHeight);
      return Math.max(0, Math.min(maxScroll, (lineIdx / Math.max(1, totalLines)) * maxScroll));
    }

    const container = scrollRef.current;
    const containerRect = container.getBoundingClientRect();
    const lineRect = lineEl.getBoundingClientRect();

    // Relative distance from container top to line top
    const relativeTop = lineRect.top - containerRect.top;
    // Viewport reading guide center (45% of container height for eye line)
    const containerCenter = containerRect.height * 0.45;
    // Fractional point within the line itself
    const clampedFraction = Math.max(0, Math.min(1, wordFraction));
    const linePointOffset = lineRect.height * clampedFraction;

    const currentScroll = container.scrollTop;
    const targetScroll = currentScroll + relativeTop + linePointOffset - containerCenter;

    const maxScroll = Math.max(0, container.scrollHeight - container.clientHeight);
    return Math.max(0, Math.min(maxScroll, targetScroll));
  }, [script.content]);

  // Calculate precise scrollTop to align any specific word with the central reading guide (45% eye-line)
  const getWordScrollPosition = useCallback((wordIdx: number): number | null => {
    if (!scrollRef.current) return null;
    const wordEl = document.getElementById(`prompter-word-${wordIdx}`);
    if (!wordEl) return null;

    const container = scrollRef.current;
    const containerRect = container.getBoundingClientRect();
    const wordRect = wordEl.getBoundingClientRect();

    const currentScroll = container.scrollTop;
    const relativeTop = wordRect.top - containerRect.top;
    const containerGuide = containerRect.height * 0.45;

    const targetScroll = currentScroll + relativeTop - containerGuide;
    const maxScroll = Math.max(0, container.scrollHeight - container.clientHeight);
    return Math.max(0, Math.min(maxScroll, targetScroll));
  }, []);

  // Find the line element closest to the central reading line
  const calculateActiveLineFromScroll = useCallback((): number => {
    if (!scrollRef.current) return 0;
    const container = scrollRef.current;
    const containerRect = container.getBoundingClientRect();
    const centerY = containerRect.top + containerRect.height * 0.45;

    const totalLines = script.content.split('\n').length;
    // Linhas estão em ordem vertical: busca binária pelo centro mais próximo
    let lo = 0;
    let hi = totalLines - 1;
    let closestLine = 0;
    let minDiff = Infinity;
    while (lo <= hi) {
      const mid = Math.floor((lo + hi) / 2);
      const el = document.getElementById(`prompter-line-${mid}`);
      if (!el) break;
      const rect = el.getBoundingClientRect();
      const lineCenter = rect.top + rect.height / 2;
      const diff = Math.abs(lineCenter - centerY);
      if (diff < minDiff) {
        minDiff = diff;
        closestLine = mid;
      }
      if (lineCenter < centerY) lo = mid + 1;
      else hi = mid - 1;
    }
    return closestLine;
  }, [script.content]);

  // Voice progress handler from VoiceFollowTracker with real-time speech cadence and exact word/trecho
  const handleVoiceProgress = useCallback((data: { 
    lineIndex: number; 
    wordFraction: number; 
    isSpeaking: boolean; 
    transcript: string;
    cadenceWpm?: number;
    cadenceRatio?: number;
    cadenceQuality?: 'slow' | 'normal' | 'fast';
    matchedGlobalWordIndex?: number;
    trechoStartWordIndex?: number;
    trechoEndWordIndex?: number;
    activeSnippet?: string;
  }) => {
    setActiveLineIndex(data.lineIndex);
    isVoiceSpeakingRef.current = data.isSpeaking;
    setIsVoiceSpeakingState(data.isSpeaking);

    if (typeof data.cadenceRatio === 'number') {
      voiceCadenceRatioRef.current = data.cadenceRatio;
    }
    if (typeof data.cadenceWpm === 'number') {
      liveCadenceWpmRef.current = data.cadenceWpm;
    }

    if (typeof data.matchedGlobalWordIndex === 'number' && data.matchedGlobalWordIndex >= 0) {
      setActiveWordIndex(data.matchedGlobalWordIndex);
      setActiveTrecho({
        startIdx: typeof data.trechoStartWordIndex === 'number' ? data.trechoStartWordIndex : data.matchedGlobalWordIndex,
        endIdx: typeof data.trechoEndWordIndex === 'number' ? data.trechoEndWordIndex : data.matchedGlobalWordIndex
      });
    }

    if (data.isSpeaking && !voiceSuspendedRef.current) {
      lastVoiceTimeRef.current = performance.now();
      // Target specific word scroll position if available, fallback to line position
      let target: number | null = null;
      if (typeof data.matchedGlobalWordIndex === 'number' && data.matchedGlobalWordIndex >= 0) {
        target = getWordScrollPosition(data.matchedGlobalWordIndex);
      }
      if (target === null) {
        target = getLineScrollPosition(data.lineIndex, data.wordFraction);
      }
      if (target !== null) {
        voiceTargetScrollRef.current = target;
      }
    }
  }, [getLineScrollPosition, getWordScrollPosition]);

  // Voice direct commands dispatcher (pausar, continuar, velocidade, reiniciar)
  const handleVoiceCommand = useCallback((cmd: 'play' | 'pause' | 'speed_up' | 'speed_down' | 'restart') => {
    switch (cmd) {
      case 'pause':
        voiceSuspendedRef.current = true;
        isVoiceSpeakingRef.current = false;
        setIsVoiceSpeakingState(false);
        setIsPlaying(false);
        setShowCountdown(false);
        syncStateToRemote({ isPlaying: false });
        break;
      case 'play':
        voiceSuspendedRef.current = false;
        setIsPlaying(true);
        syncStateToRemote({ isPlaying: true });
        break;
      case 'speed_up': {
        const nextSpeed = Math.min(10, +(configRef.current.speed + 0.5).toFixed(1));
        onUpdateConfigRef.current({ speed: nextSpeed });
        syncStateToRemote({ speed: nextSpeed });
        break;
      }
      case 'speed_down': {
        const nextSpeed = Math.max(0.5, +(configRef.current.speed - 0.5).toFixed(1));
        onUpdateConfigRef.current({ speed: nextSpeed });
        syncStateToRemote({ speed: nextSpeed });
        break;
      }
      case 'restart':
        voiceSuspendedRef.current = true;
        setIsPlaying(false);
        setShowCountdown(false);
        programmaticScrollUntilRef.current = Date.now() + 600;
        if (scrollRef.current) scrollRef.current.scrollTop = 0;
        voiceTargetScrollRef.current = 0;
        setActiveLineIndex(0);
        setActiveWordIndex(0);
        setActiveTrecho({ startIdx: 0, endIdx: 0 });
        setProgress(0);
        syncStateToRemote({ isPlaying: false, progressPercent: 0 });
        break;
    }
  }, [syncStateToRemote]);

  // When Voice Follow is engaged, initialize target anchor at current scroll position
  useEffect(() => {
    if (isVoiceFollowActive && scrollRef.current) {
      voiceTargetScrollRef.current = scrollRef.current.scrollTop;
    }
    if (!isVoiceFollowActive) {
      isVoiceSpeakingRef.current = false;
      setIsVoiceSpeakingState(false);
    }
  }, [isVoiceFollowActive]);

  // Roteiro trocou: posição antiga pode estar além do fim do novo texto
  useEffect(() => {
    setActiveWordIndex(0);
    setActiveTrecho({ startIdx: 0, endIdx: 0 });
    setActiveLineIndex(0);
    voiceTargetScrollRef.current = null;
  }, [script.id, script.content]);

  // Render non-spoken cue cards, pauses, notes, and block headers
  const renderMarkerParts = (rawLine: string) => {
    const upper = rawLine.trim().toUpperCase();
    if (upper === '[PAUSA]') {
      return (
        <div className="my-10 border-t border-amber-500 flex justify-center">
          <Pause className="w-8 h-8 text-amber-500 -mt-4 bg-inherit px-2" />
        </div>
      );
    }
    if (upper.startsWith('[CUE:')) {
      const colonIdx = rawLine.indexOf(':');
      return (
        <div className="float-right clear-right bg-blue-900/40 text-blue-300 p-3 rounded-lg text-sm w-64 ml-8 mb-4 border border-blue-500 shadow-xl" style={{fontSize: 'max(14px, 0.4em)'}}>
          {rawLine.slice(colonIdx + 1, -1).trim()}
        </div>
      );
    }
    if (upper.startsWith('[NOTA:')) {
      const colonIdx = rawLine.indexOf(':');
      return <span className="text-gray-500 italic block my-4" style={{fontSize: 'max(16px, 0.6em)'}}>{rawLine.slice(colonIdx + 1, -1).trim()}</span>;
    }
    if (upper.startsWith('[BLOCO:') || upper.startsWith('[SEÇÃO:') || upper.startsWith('[SECAO:') || upper.startsWith('[SEGMENTO:')) {
      const colonIdx = rawLine.indexOf(':');
      return (
        <div className="my-6 border-l-4 border-amber-500 pl-3 py-1 bg-amber-500/10 text-amber-400 font-bold text-sm tracking-wider uppercase">
          {rawLine.slice(colonIdx + 1, -1).trim()}
        </div>
      );
    }
    return <span>{rawLine}</span>;
  };

  // Render spoken words with granular word-level and trecho-level tracking
  const renderLineTokens = (lineIdx: number, rawLine: string) => {
    const lineToken = tokenized.lines[lineIdx];
    if (!lineToken || lineToken.words.length === 0) {
      return renderMarkerParts(rawLine);
    }

    const parts = rawLine.split(/(\[(?:PAUSA|ÊNFASE|ENFASE|CUE|NOTA|BLOCO|SEÇÃO|SECAO|SEGMENTO)(?::[^\]]+)?\])/gi);
    let wordPointer = lineToken.startGlobalIdx;

    return parts.map((part, pIdx) => {
      if (!part) return null;
      const upper = part.toUpperCase();

      if (upper === '[PAUSA]') {
        return (
          <div key={pIdx} className="my-10 border-t border-amber-500 flex justify-center">
            <Pause className="w-8 h-8 text-amber-500 -mt-4 bg-inherit px-2" />
          </div>
        );
      }
      if (upper.startsWith('[CUE:')) {
        const colonIdx = part.indexOf(':');
        return (
          <div key={pIdx} className="float-right clear-right bg-blue-900/40 text-blue-300 p-3 rounded-lg text-sm w-64 ml-8 mb-4 border border-blue-500 shadow-xl" style={{fontSize: 'max(14px, 0.4em)'}}>
            {part.slice(colonIdx + 1, -1).trim()}
          </div>
        );
      }
      if (upper.startsWith('[NOTA:')) {
        const colonIdx = part.indexOf(':');
        return <span key={pIdx} className="text-gray-500 italic block my-4" style={{fontSize: 'max(16px, 0.6em)'}}>{part.slice(colonIdx + 1, -1).trim()}</span>;
      }
      if (upper.startsWith('[BLOCO:') || upper.startsWith('[SEÇÃO:') || upper.startsWith('[SECAO:') || upper.startsWith('[SEGMENTO:')) {
        const colonIdx = part.indexOf(':');
        return (
          <div key={pIdx} className="my-6 border-l-4 border-amber-500 pl-3 py-1 bg-amber-500/10 text-amber-400 font-bold text-sm tracking-wider uppercase">
            {part.slice(colonIdx + 1, -1).trim()}
          </div>
        );
      }

      // Marcador sem ':' ou com parâmetro ([PAUSA: 3s], [SEÇÃO], [ÊNFASE])
      // também não é fala: não consome índice de palavra.
      if (/^\[(?:PAUSA|ÊNFASE|ENFASE|CUE|NOTA|BLOCO|SEÇÃO|SECAO|SEGMENTO)(?::[^\]]*)?\]$/i.test(part.trim()) &&
          !upper.startsWith('[ÊNFASE:') && !upper.startsWith('[ENFASE:')) {
        return null;
      }
      const isEmphasis = upper.startsWith('[ÊNFASE:') || upper.startsWith('[ENFASE:');
      let textToRender = part;
      if (isEmphasis) {
        const colonIdx = part.indexOf(':');
        textToRender = part.slice(colonIdx + 1, -1).trim();
      }

      const rawWords = textToRender.split(/\s+/).filter(Boolean);

      return (
        <span key={pIdx} className={isEmphasis ? 'font-bold' : ''}>
          {rawWords.map((rw, rwIdx) => {
            const isSpokenWord = normalizeVoiceText(rw.replace(/^[^\w\u00C0-\u017F]+|[^\w\u00C0-\u017F]+$/g, '')) !== '';
            const currentWordIdx = isSpokenWord ? wordPointer++ : -1;
            const isWordInActiveTrecho = isVoiceFollowActive && isVoiceSpeakingState && (
              currentWordIdx >= activeTrecho.startIdx - 1 &&
              currentWordIdx <= activeTrecho.endIdx + 1
            );
            const isWordRead = isVoiceFollowActive && (
              currentWordIdx < (isVoiceSpeakingState ? activeTrecho.startIdx - 1 : activeWordIndex)
            );

            return (
              <span
                key={`${lineIdx}-${currentWordIdx}-${rwIdx}`}
                id={currentWordIdx >= 0 ? `prompter-word-${currentWordIdx}` : undefined}
                data-word-idx={currentWordIdx}
                className={`transition-all duration-150 inline-block mr-[0.28em] ${
                  isWordInActiveTrecho
                    ? 'bg-amber-400/25 text-amber-200 font-bold px-1.5 py-0.5 rounded-lg border-b-2 border-amber-400 shadow-[0_0_12px_rgba(251,191,36,0.4)] scale-[1.03]'
                    : isWordRead
                      ? 'text-gray-400/60'
                      : isEmphasis
                        ? 'text-amber-400 font-bold'
                        : ''
                }`}
              >
                {rw}
              </span>
            );
          })}
        </span>
      );
    });
  };

  // Content Renderer with visual cue markers and granular per-word DOM anchors
  const renderContent = (content: string, idSuffix = '') => {
    const lines = content.split('\n');
    return lines.map((line, i) => {
      if (!line.trim()) {
        return <div key={i} id={`prompter-line-${i}${idSuffix}`} data-line-idx={i} className="h-6" />;
      }

      const isCurrentSpokenLine = isVoiceFollowActive && activeLineIndex === i;

      return (
        <div 
          key={i} 
          id={`prompter-line-${i}${idSuffix}`}
          data-line-idx={i}
          className={`mb-4 transition-all duration-300 rounded-xl px-3 -mx-3 ${
            isCurrentSpokenLine 
              ? 'border-l-4 border-amber-400/80 pl-3 bg-amber-500/[0.04]' 
              : ''
          }`}
        >
          {renderLineTokens(i, line)}
        </div>
      );
    });
  };

  const updateScrollMetrics = useCallback(() => {
    if (!scrollRef.current) return;
    const { scrollTop, scrollHeight, clientHeight } = scrollRef.current;
    const maxScroll = Math.max(1, scrollHeight - clientHeight);
    const currProgress = Math.min(100, Math.max(0, (scrollTop / maxScroll) * 100));
    if (Math.abs(currProgress - progressRef.current) >= 0.1) setProgress(currProgress);

    const pixelsRemaining = maxScroll - scrollTop;
    const pxPerSec = (configRef.current.speed || 2) * 20;
    const remaining = pxPerSec > 0 ? pixelsRemaining / pxPerSec : 0;
    if (Math.abs(remaining - remainingRef.current) >= 1) setEstimatedRemainingSeconds(remaining);
  }, []);

  // Smooth Scroll Engine with Voice Follow Speech Rhythm & Cadence Control
  const animate = useCallback((time: number) => {
    if (lastTimeRef.current !== undefined && scrollRef.current) {
      const delta = Math.min(100, time - lastTimeRef.current);
      const isVoiceActive = isVoiceFollowActiveRef.current;
      const voiceTarget = voiceTargetScrollRef.current;
      const isSpeakingNow = !voiceSuspendedRef.current && (isVoiceSpeakingRef.current || (performance.now() - lastVoiceTimeRef.current) < 1400);

      if (isVoiceActive) {
        const currentScroll = scrollRef.current.scrollTop;

        // Smoothly interpolate speech cadence ratio matching voice rhythm
        const targetCadence = voiceCadenceRatioRef.current;
        const lerpCadenceFactor = Math.min(1.0, (delta / 1000) * 4.0);
        smoothedCadenceRatioRef.current += (targetCadence - smoothedCadenceRatioRef.current) * lerpCadenceFactor;

        // Dynamically match forward pace to detected real-time speech cadence
        const baseSpeed = Math.max(1.5, configRef.current.speed || 2);
        const cadenceSpeedMultiplier = Math.max(0.6, Math.min(2.2, smoothedCadenceRatioRef.current));
        const matchedForwardPace = baseSpeed * cadenceSpeedMultiplier * 20;

        if (isSpeakingNow) {
          // Continuous scroll driven directly by voice cadence
          let scrollDelta = matchedForwardPace * (delta / 1000);

          // If we have a target word scroll position, apply gentle spring correction to center the active trecho
          if (voiceTarget !== null) {
            const diff = voiceTarget - currentScroll;
            const absDiff = Math.abs(diff);

            if (absDiff > 1.5) {
              const trackingFactor = absDiff > 200 ? 7.0 : absDiff > 60 ? 4.5 : 2.5;
              const lerpStep = diff * Math.min(0.25, (delta / 1000) * trackingFactor);
              scrollDelta += lerpStep;
            }
          }

          const maxScroll = Math.max(0, scrollRef.current.scrollHeight - scrollRef.current.clientHeight);
          const nextScroll = Math.max(0, Math.min(maxScroll, currentScroll + scrollDelta));
          scrollRef.current.scrollTop = nextScroll;
          // Não sobrescreve voiceTargetScrollRef: ele é a âncora da palavra
          // casada e a mola acima corrige em direção a ela a cada frame.
        } else {
          // Voice paused/silent: hold smoothly right at current position without drifting
        }

        updateScrollMetrics();
        const approxLine = calculateActiveLineFromScroll();
        if (approxLine !== activeLineIndexRef.current) setActiveLineIndex(approxLine);
      } else if (isPlayingRef.current) {
        // Standard linear auto-scroll when Voice Follow is not driving
        const scrollAmount = (configRef.current.speed * 20) * (delta / 1000);
        scrollRef.current.scrollTop += scrollAmount;
        updateScrollMetrics();

        const approxLine = calculateActiveLineFromScroll();
        if (approxLine !== activeLineIndexRef.current) setActiveLineIndex(approxLine);
      }
    }

    lastTimeRef.current = time;
    if (isPlayingRef.current || isVoiceFollowActiveRef.current) {
      requestRef.current = requestAnimationFrame(animate);
    }
  }, [updateScrollMetrics, calculateActiveLineFromScroll]);

  useEffect(() => {
    if (isPlaying || isVoiceFollowActive) {
      requestRef.current = requestAnimationFrame(animate);
    } else {
      if (requestRef.current) cancelAnimationFrame(requestRef.current);
      lastTimeRef.current = undefined;
    }
    return () => {
      if (requestRef.current) cancelAnimationFrame(requestRef.current);
    };
  }, [isPlaying, isVoiceFollowActive, animate]);

  const handleManualScroll = () => {
    if (scrollRef.current) {
      updateScrollMetrics();
      const currentLine = calculateActiveLineFromScroll();
      if (currentLine !== activeLineIndexRef.current) setActiveLineIndex(currentLine);
      // onScroll também dispara no scroll programático (animação/pulo):
      // só sincroniza a palavra em arrasto manual com a voz em silêncio,
      // senão a posição casada voltava ao início da linha a cada frame.
      const isProgrammatic = Date.now() < programmaticScrollUntilRef.current;
      if (isVoiceFollowActiveRef.current && !isVoiceSpeakingRef.current && !isProgrammatic) {
        voiceTargetScrollRef.current = scrollRef.current.scrollTop;
        const lineToken = tokenized.lines[currentLine];
        if (lineToken && lineToken.words.length > 0) {
          const firstWordIdx = lineToken.startGlobalIdx;
          setActiveWordIndex(firstWordIdx);
          setActiveTrecho({ startIdx: firstWordIdx, endIdx: firstWordIdx });
        }
      }
    }
  };

  // Jump to specific line (used by Voice Follow, Escaleta, and Remote)
  const jumpToLine = useCallback((targetLine: number) => {
    programmaticScrollUntilRef.current = Date.now() + 800;
    setActiveLineIndex(targetLine);
    const lineToken = tokenized.lines[targetLine];
    if (lineToken && lineToken.words.length > 0) {
      const firstWordIdx = lineToken.startGlobalIdx;
      setActiveWordIndex(firstWordIdx);
      setActiveTrecho({ startIdx: firstWordIdx, endIdx: firstWordIdx });
      const targetScroll = getWordScrollPosition(firstWordIdx);
      if (targetScroll !== null && scrollRef.current) {
        voiceTargetScrollRef.current = targetScroll;
        scrollRef.current.scrollTo({
          top: targetScroll,
          behavior: 'smooth'
        });
        return;
      }
    }

    const targetScroll = getLineScrollPosition(targetLine, 0.2);
    if (targetScroll !== null && scrollRef.current) {
      voiceTargetScrollRef.current = targetScroll;
      scrollRef.current.scrollTo({
        top: targetScroll,
        behavior: 'smooth'
      });
    }
  }, [getLineScrollPosition, getWordScrollPosition, tokenized.lines]);

  // Keyboard Shortcuts & Pedals (Dynamic Custom Mappings)
  useEffect(() => {
    const bindings = {
      ...DEFAULT_KEY_BINDINGS,
      ...(config.customKeyBindings || {})
    };

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement || e.target instanceof HTMLSelectElement) return;
      if ((e.target as HTMLElement)?.isContentEditable) return;
      // Com modal aberto, atalhos do prompter não disparam por trás dele
      if (anyModalOpenRef.current) return;

      const code = e.code;

      // Play / Pause check (segurar a tecla não alterna repetidamente)
      if (bindings.playPause?.includes(code)) {
        if (e.repeat) return;
        e.preventDefault();
        triggerTogglePlay();
        return;
      }

      // Speed Up check
      if (bindings.speedUp?.includes(code)) {
        e.preventDefault();
        onUpdateConfig({ speed: Math.min(10, Math.round((config.speed + 0.5) * 10) / 10) });
        return;
      }

      // Speed Down check
      if (bindings.speedDown?.includes(code)) {
        e.preventDefault();
        onUpdateConfig({ speed: Math.max(0.5, Math.round((config.speed - 0.5) * 10) / 10) });
        return;
      }

      // Restart check
      if (bindings.restart?.includes(code)) {
        if (e.repeat) return;
        e.preventDefault();
        if (scrollRef.current) scrollRef.current.scrollTop = 0;
        return;
      }

      // Rewind check
      if (bindings.rewind?.includes(code)) {
        e.preventDefault();
        if (scrollRef.current) {
          const pxToJump = config.speed * 20 * 5;
          scrollRef.current.scrollTop = Math.max(0, scrollRef.current.scrollTop - pxToJump);
        }
        return;
      }

      // Fast Forward check
      if (bindings.fastForward?.includes(code)) {
        e.preventDefault();
        if (scrollRef.current) {
          const pxToJump = config.speed * 20 * 5;
          scrollRef.current.scrollTop += pxToJump;
        }
        return;
      }

      // Standard Navigation & Prompter Utilities
      switch (code) {
        case 'BracketLeft':
          onUpdateConfig({ fontSize: Math.max(20, config.fontSize - 4) });
          break;
        case 'BracketRight':
          onUpdateConfig({ fontSize: Math.min(150, config.fontSize + 4) });
          break;
        case 'KeyF':
          if (!document.fullscreenElement) document.documentElement.requestFullscreen?.();
          else if (document.exitFullscreen) document.exitFullscreen?.();
          break;
        case 'Escape':
          if (document.fullscreenElement) {
            document.exitFullscreen?.().then(() => onClose()).catch(() => onClose());
          } else {
            onClose();
          }
          break;
        case 'KeyB':
          if (scrollRef.current) {
            setBookmarks(prev => [...prev, { id: Date.now().toString(), scrollPosition: scrollRef.current!.scrollTop, createdAt: Date.now() }]);
          }
          break;
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [config.customKeyBindings, config.speed, config.fontSize, onClose, onUpdateConfig, triggerTogglePlay]);

  // Bluetooth Gamepad / Foot Pedal Poller with Custom Button Mapping
  useEffect(() => {
    if (config.pedalShortcutsEnabled === false) return;

    const bindings = {
      ...DEFAULT_KEY_BINDINGS,
      ...(config.customKeyBindings || {})
    };
    const playBtnIdx = bindings.pedalPlayButton ?? 0;
    const speedUpBtnIdx = bindings.pedalSpeedUpButton ?? 12;
    const speedDownBtnIdx = bindings.pedalSpeedDownButton ?? 13;

    // Estado por aparelho+botão: segurar o pedal não redispara quando a
    // config muda nem quando um segundo gamepad entra na lista.
    const prevPressed = new Map<string, boolean>();
    const wasPressed = (key: string, pressed: boolean) => {
      const prev = prevPressed.get(key) ?? false;
      prevPressed.set(key, pressed);
      return pressed && !prev;
    };

    const gamepadInterval = setInterval(() => {
      if (typeof navigator === 'undefined' || !navigator.getGamepads) return;
      const gamepads = navigator.getGamepads();
      for (let i = 0; i < gamepads.length; i++) {
        const gp = gamepads[i];
        if (!gp || !gp.buttons) continue;
        if (wasPressed(`${i}:${playBtnIdx}`, !!gp.buttons[playBtnIdx]?.pressed)) {
          triggerTogglePlay();
        }
        if (wasPressed(`${i}:${speedUpBtnIdx}`, !!gp.buttons[speedUpBtnIdx]?.pressed)) {
          onUpdateConfigRef.current({ speed: Math.min(10, Math.round((configRef.current.speed + 0.5) * 10) / 10) });
        }
        if (wasPressed(`${i}:${speedDownBtnIdx}`, !!gp.buttons[speedDownBtnIdx]?.pressed)) {
          onUpdateConfigRef.current({ speed: Math.max(0.5, Math.round((configRef.current.speed - 0.5) * 10) / 10) });
        }
      }
    }, 120);

    return () => clearInterval(gamepadInterval);
  }, [config.pedalShortcutsEnabled, config.customKeyBindings, triggerTogglePlay]);

  const formatRemainingTime = () => {
    return formatTime(estimatedRemainingSeconds);
  };

  // Target time pacing check
  const targetSeconds = (config.targetMinutes || 0) * 60;
  const isPacingOvertime = targetSeconds > 0 && estimatedRemainingSeconds > targetSeconds;

  return (
    <div className={`fixed inset-0 overflow-hidden flex flex-col font-mono selection:bg-amber-500/30 ${getThemeClasses()}`}>
      {/* Studio Theme Scanlines */}
      {config.theme === AppTheme.STUDIO && <div className="scanlines pointer-events-none"></div>}

      {/* Integrated Camera Background Video & Recording */}
      <CameraRecorder
        isEnabled={isCameraActive}
        opacity={cameraOpacity}
        onToggleEnabled={(enabled) => { setIsCameraActive(enabled); onUpdateConfig({ cameraEnabled: enabled }); }}
        onChangeOpacity={(op) => { setCameraOpacity(op); onUpdateConfig({ cameraOpacity: op }); }}
        isVoiceFollowActive={isVoiceFollowActive}
        onRecordingChange={(recording) => {
          setIsCameraRecording(recording);
          if (recording) {
            if (isVoiceFollowActiveRef.current && scrollRef.current) {
              voiceTargetScrollRef.current = scrollRef.current.scrollTop;
              lastVoiceTimeRef.current = performance.now();
            } else if (!isPlayingRef.current) {
              setIsPlaying(true);
            }
          } else {
            if (isPlayingRef.current) {
              setIsPlaying(false);
            }
          }
        }}
      />

      {/* Quick Top-Left Back / Close Button & Mobile Remote Latency Monitor */}
      <div className="absolute top-safe left-3 sm:left-6 z-40 flex items-center gap-2">
        <button
          onClick={onClose}
          className="flex items-center gap-1.5 px-3 py-1.5 rounded-full bg-black/75 hover:bg-black/90 active:bg-red-950/80 text-gray-200 hover:text-white border border-gray-700/80 backdrop-blur-md shadow-2xl text-xs font-semibold transition-all touch-manipulation cursor-pointer active:scale-95"
          title="Fechar teleprompter e voltar ao editor"
        >
          <ArrowLeft size={14} />
          <span className="hidden sm:inline">Voltar ao Editor</span>
          <span className="sm:hidden">Sair</span>
        </button>

        {/* Visual Signal Strength & Latency Monitor for Remote Mobile Pairing */}
        <RemoteLatencyIndicator
          status={remoteStatus}
          controllersCount={controllersCount}
          onOpenVerifier={() => setIsBluetoothVerifierOpen(true)}
        />
      </div>

      {/* Live Recording Pulsing Studio Badge */}
      {config.theme === AppTheme.STUDIO && isPlaying && (
        <div className="absolute top-safe right-3 sm:right-6 z-30 flex items-center gap-1.5 sm:gap-2 bg-red-600/10 border border-red-500/30 px-2.5 sm:px-3 py-1 rounded-full animate-pulse backdrop-blur">
          <div className="w-2.5 h-2.5 sm:w-3 sm:h-3 bg-red-500 rounded-full"></div>
          <span className="text-red-500 font-bold tracking-widest text-xs sm:text-sm">NO AR</span>
        </div>
      )}

      {/* Progress Bar & Time */}
      {config.showProgressBar && (
        <div className="absolute top-0 left-0 right-0 h-1.5 bg-gray-900 z-30">
          <div className="h-full bg-amber-500 transition-all duration-300" style={{ width: `${progress}%` }}></div>
        </div>
      )}

      {/* Time Remaining & Target Pacing Bar */}
      {config.showTimeRemaining && (
        <div className="absolute top-safe left-1/2 -translate-x-1/2 z-30 flex items-center gap-1.5 sm:gap-2 max-w-[95%]">
          <div className="bg-black/70 backdrop-blur px-2.5 sm:px-3 py-1 rounded-md text-amber-500 font-mono text-xs sm:text-sm shadow-xl border border-gray-800 flex items-center gap-1 sm:gap-1.5 shrink-0">
            <Clock size={12} />
            <span>-{formatRemainingTime()}</span>
          </div>

          {targetSeconds > 0 && (
            <div className={`px-2 py-0.5 sm:px-2.5 sm:py-1 rounded-md text-[10px] sm:text-xs font-bold font-mono border backdrop-blur truncate ${
              isPacingOvertime
                ? 'bg-red-950/80 border-red-500 text-red-300 animate-pulse'
                : 'bg-emerald-950/80 border-emerald-500 text-emerald-300'
            }`}>
              Meta: {config.targetMinutes}m • {isPacingOvertime ? 'Ritmo Lento' : 'No Ritmo'}
            </div>
          )}
        </div>
      )}

      {/* Screen Orientation Auto-Recognition Notification Toast */}
      {orientationNotice && (
        <div className="fixed top-6 left-1/2 -translate-x-1/2 z-50 px-5 py-2.5 bg-black/90 backdrop-blur-md border border-amber-500/60 rounded-full text-amber-300 text-xs sm:text-sm font-semibold shadow-2xl flex items-center gap-2.5 animate-in fade-in slide-in-from-top-4 duration-300 pointer-events-none">
          <Smartphone size={16} className={`transition-transform duration-300 ${isLandscape ? 'rotate-90 text-amber-400' : 'text-amber-400'}`} />
          <span>{orientationNotice}</span>
        </div>
      )}

      {/* The Scrollable Prompter Area */}
      <div 
        ref={scrollRef}
        onScroll={handleManualScroll}
        onDoubleClick={triggerTogglePlay}
        className={`flex-1 overflow-y-auto no-scrollbar pt-[50vh] pb-[50vh] relative z-10 transition-all duration-300 ${getTransformClasses()}`}
        style={{ 
          fontSize: `${effectiveFontSize}px`, 
          lineHeight: config.lineHeight,
          letterSpacing: `${config.letterSpacing}px`,
          transform: config.rotation ? `rotate(${config.rotation}deg)` : undefined
        }}
      >
        <div 
          className="mx-auto transition-all duration-300" 
          style={{ 
            width: `${effectiveWidth}%`,
            maxWidth: isPortrait ? '100%' : '1400px',
            columnCount: effectiveColumnMode === 'double' ? 2 : 1,
            columnGap: '8rem'
          }}
        >
          {effectiveColumnMode === 'single' ? (
            <div className="whitespace-pre-wrap">
              {renderContent(script.content)}
            </div>
          ) : (
            <div className="flex gap-16">
              <div className="flex-1 whitespace-pre-wrap">{renderContent(script.content)}</div>
              <div className="flex-1 whitespace-pre-wrap border-l border-gray-800/50 pl-16 opacity-80">{renderContent(script.content, '-dup')}</div>
            </div>
          )}
        </div>
      </div>

      {/* Visual Central Reading Marker */}
      {config.highlightCurrentLine && (
        <div className="absolute top-1/2 left-0 right-0 h-0.5 bg-amber-500/30 z-0 pointer-events-none before:content-[''] before:absolute before:-top-4 before:left-0 before:w-full before:h-8 before:bg-gradient-to-b before:from-transparent before:via-amber-500/5 before:to-transparent">
          <div className="absolute top-1/2 left-4 -translate-y-1/2 w-0 h-0 border-y-[6px] border-y-transparent border-l-[8px] border-l-amber-500"></div>
          <div className="absolute top-1/2 right-4 -translate-y-1/2 w-0 h-0 border-y-[6px] border-y-transparent border-r-[8px] border-r-amber-500"></div>
        </div>
      )}

      {/* Voice Follow Speech Recognition Module */}
      <VoiceFollowTracker
        isEnabled={isVoiceFollowActive}
        scriptContent={script.content}
        currentLineIndex={activeLineIndex}
        currentWordIndex={activeWordIndex}
        onVoiceProgress={handleVoiceProgress}
        onVoiceCommand={handleVoiceCommand}
        isCameraRecording={isCameraRecording}
        onToggleVoice={(en) => {
          setIsVoiceFollowActive(en);
          onUpdateConfig({ voiceFollowEnabled: en });
        }}
      />

      {/* Floating Action Buttons: Remote Quick-Pair & Escaleta & Play */}
      <div className="absolute bottom-5 sm:bottom-8 right-3 sm:right-8 z-40 flex items-center gap-2 sm:gap-3 pb-safe">
        {/* Remote Pairing Quick Icon */}
        <button
          onClick={() => setIsRemoteModalOpen(true)}
          className={`flex items-center gap-1.5 sm:gap-2 px-3 sm:px-3.5 py-2.5 sm:py-3 rounded-full border shadow-2xl transition-all hover:scale-105 active:scale-95 ${
            controllersCount > 0
              ? 'bg-emerald-950/90 border-emerald-500 text-emerald-300'
              : 'bg-[#1E2030]/95 border-gray-700 text-gray-300 hover:text-amber-400'
          }`}
          title={controllersCount > 0 ? `${controllersCount} celular(es) conectado(s)` : 'Conectar controle remoto via QR Code'}
        >
          <Smartphone size={18} />
          <span className="text-xs font-semibold pr-0.5 hidden sm:inline">
            {controllersCount > 0 ? `${controllersCount} conectado` : 'QR Code Celular'}
          </span>
          <span className="text-xs font-semibold sm:hidden">
            {controllersCount > 0 ? `${controllersCount}` : 'QR'}
          </span>
        </button>

        {/* Escaleta Quick Drawer Button */}
        <button
          onClick={() => setIsEscaletaOpen(true)}
          className="p-2.5 sm:p-3.5 bg-[#1E2030]/90 hover:bg-gray-700 border border-gray-700 rounded-full text-gray-300 hover:text-amber-400 shadow-2xl transition-all hover:scale-105 active:scale-95"
          title="Abrir escaleta de blocos"
        >
          <ListOrdered size={18} />
        </button>

        {/* Main Floating Play/Pause Button */}
        <button 
          onClick={triggerTogglePlay}
          className={`w-12 h-12 sm:w-16 sm:h-16 rounded-full flex items-center justify-center shadow-2xl transition-all hover:scale-105 active:scale-95 ${
            isPlaying 
              ? 'bg-[#1E2030] text-amber-500 border border-amber-500/30' 
              : 'bg-amber-500 text-[#0A0A0F] shadow-amber-500/20'
          }`}
        >
          {isPlaying ? <Pause size={24} fill="currentColor" /> : <Play size={24} fill="currentColor" className="ml-0.5" />}
        </button>
      </div>

      {/* Countdown Overlay (3, 2, 1, AÇÃO!) */}
      {showCountdown && (
        <CountdownOverlay
          durationSeconds={config.countdownDuration || 3}
          onComplete={() => {
            setShowCountdown(false);
            setIsPlaying(true);
            syncStateToRemote({ isPlaying: true });
          }}
          onCancel={() => setShowCountdown(false)}
        />
      )}

      {/* Discreet Tablet / Mobile Install Tip Bar when not playing */}
      {showTabletTip && !isPlaying && !pwaState.isInstalled && (
        <div className="absolute top-3 left-1/2 -translate-x-1/2 z-30 flex items-center gap-2 bg-[#12131C]/90 border border-amber-500/40 text-gray-200 px-3 py-1.5 rounded-full text-xs shadow-xl backdrop-blur-md animate-fadeIn">
          <span className="text-amber-400 font-semibold">Dica para {pwaState.platformName}:</span>
          <span className="hidden sm:inline text-gray-300">Baixe o app para leitura em tela cheia sem barras</span>
          <button
            onClick={() => setIsInstallGuideOpen(true)}
            className="text-amber-400 hover:text-amber-300 font-bold underline flex items-center gap-1 ml-1"
          >
            <Download size={13} /> Instalar
          </button>
          <button
            onClick={() => setShowTabletTip(false)}
            className="text-gray-400 hover:text-white p-0.5 rounded ml-1"
            title="Fechar dica"
          >
            <X size={14} />
          </button>
        </div>
      )}

      {/* Escaleta / Blocks Drawer */}
      <EscaletaDrawer
        isOpen={isEscaletaOpen}
        onClose={() => setIsEscaletaOpen(false)}
        blocks={blocks}
        activeLineIndex={activeLineIndex}
        onSelectBlock={(block) => jumpToLine(block.lineIndex)}
      />

      {/* QR Code Remote Pairing Modal */}
      <RemotePairModal
        isOpen={isRemoteModalOpen}
        onClose={() => setIsRemoteModalOpen(false)}
        roomCode={roomCode}
        onChangeRoomCode={(newCode) => {
          setRoomCode(newCode);
          sessionStorage.setItem('tp_room_code', newCode);
        }}
        controllersCount={controllersCount}
        onOpenBluetoothVerifier={() => setIsBluetoothVerifierOpen(true)}
      />

      {/* Complete Controls HUD */}
      <ControlsHud 
        config={config} 
        onUpdateConfig={onUpdateConfig} 
        isPlaying={isPlaying} 
        onTogglePlay={triggerTogglePlay}
        onReset={() => {
          programmaticScrollUntilRef.current = Date.now() + 600;
          if (scrollRef.current) scrollRef.current.scrollTop = 0;
          setProgress(0);
          setActiveLineIndex(0);
          setActiveWordIndex(0);
          setActiveTrecho({ startIdx: 0, endIdx: 0 });
          voiceTargetScrollRef.current = 0;
        }}
        onClose={onClose}
        onOpenRemotePair={() => setIsRemoteModalOpen(true)}
        controllersCount={controllersCount}
        onOpenEscaleta={() => setIsEscaletaOpen(true)}
        blocksCount={blocks.length}
        onToggleCamera={() => { const next = !isCameraActiveRef.current; setIsCameraActive(next); onUpdateConfig({ cameraEnabled: next }); }}
        isCameraActive={isCameraActive}
        onToggleVoiceFollow={() => {
          const next = !isVoiceFollowActive;
          setIsVoiceFollowActive(next);
          onUpdateConfig({ voiceFollowEnabled: next });
        }}
        isVoiceFollowActive={isVoiceFollowActive}
        onOpenShortcuts={() => setIsShortcutsModalOpen(true)}
        onOpenInstallGuide={() => setIsInstallGuideOpen(true)}
        isPWAInstalled={pwaState.isInstalled}
        onOpenBluetoothVerifier={() => setIsBluetoothVerifierOpen(true)}
        scriptContent={script.content}
        scriptTitle={script.title}
        isBluetoothConnected={connectedMobileDevices.some(d => d.bluetoothConnected)}
        hasMobileConnected={controllersCount > 0 || connectedMobileDevices.length > 0}
      />

      {/* Keyboard & Bluetooth Pedal Mapping Modal */}
      <ShortcutsModal
        isOpen={isShortcutsModalOpen}
        onClose={() => setIsShortcutsModalOpen(false)}
        bindings={config.customKeyBindings || DEFAULT_KEY_BINDINGS}
        onSaveBindings={(newBindings) => {
          onUpdateConfig({ customKeyBindings: newBindings });
        }}
        pedalEnabled={config.pedalShortcutsEnabled ?? true}
        onTogglePedal={(enabled) => {
          onUpdateConfig({ pedalShortcutsEnabled: enabled });
        }}
        onOpenBluetoothVerifier={() => setIsBluetoothVerifierOpen(true)}
      />

      {/* Bluetooth & Mobile Connection Verifier Modal */}
      <BluetoothVerifierModal
        isOpen={isBluetoothVerifierOpen}
        onClose={() => setIsBluetoothVerifierOpen(false)}
        roomCode={roomCode}
        controllersCount={controllersCount}
        connectedMobileDevices={connectedMobileDevices}
        onOpenQrPair={() => setIsRemoteModalOpen(true)}
        onOpenShortcuts={() => setIsShortcutsModalOpen(true)}
        onSendTestSignal={triggerTogglePlay}
      />

      {/* Install Guide Modal */}
      <InstallGuideModal
        isOpen={isInstallGuideOpen}
        onClose={() => setIsInstallGuideOpen(false)}
        pwaState={pwaState}
      />
    </div>
  );
}
