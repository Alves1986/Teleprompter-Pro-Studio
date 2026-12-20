import { useState, useEffect, useRef } from 'react';
import { Play, Pause, RotateCcw, FastForward, Rewind, Plus, Minus, ArrowLeft, Smartphone, WifiOff, QrCode, Download, RefreshCw, Camera, Radio, CheckCircle, X } from 'lucide-react';
import RemotePairModal from './RemotePairModal';
import QrScannerModal from './QrScannerModal';
import BluetoothVerifierModal from './BluetoothVerifierModal';
import { useOrientation } from '../hooks/useOrientation';
import { usePWAInstall } from '../hooks/usePWAInstall';
import InstallGuideModal from './InstallGuideModal';
import RemoteLatencyIndicator from './RemoteLatencyIndicator';
import { RemoteClient, ConnectionMode, RemoteStatus, extractRoomCode, generateRoomCode } from '../services/remoteService';
import { detectCurrentDevice } from '../services/deviceDetection';

interface RemoteState {
  isPlaying: boolean;
  speed: number;
  fontSize: number;
  progressPercent: number;
  scriptTitle: string;
  wordCount: number;
  cuePoints?: string[];
  activeCue?: string;
}

interface Props {
  initialRoomCode?: string;
  onExit?: () => void;
}

export default function RemoteControlPad({ initialRoomCode = '', onExit }: Props) {
  const [roomCode, setRoomCode] = useState(() => extractRoomCode(initialRoomCode) || generateRoomCode());
  const [isConnected, setIsConnected] = useState(false);
  const [hasHost, setHasHost] = useState(false);
  const [isConnecting, setIsConnecting] = useState(false);
  const [connectionHandshakeProgress, setConnectionHandshakeProgress] = useState(100);
  const [scanNotice, setScanNotice] = useState<string | null>(null);
  const [connectionMode, setConnectionMode] = useState<ConnectionMode>('disconnected');
  const [remoteStatus, setRemoteStatus] = useState<RemoteStatus | null>(null);
  const [showQrModal, setShowQrModal] = useState(false);
  const [showScannerModal, setShowScannerModal] = useState(false);
  const [showInstallGuide, setShowInstallGuide] = useState(false);
  const [showBluetoothVerifier, setShowBluetoothVerifier] = useState(false);
  const [detectedMobileBluetoothDevices, setDetectedMobileBluetoothDevices] = useState<string[]>([]);
  const [mobileProfile] = useState(() => detectCurrentDevice());
  const pwaState = usePWAInstall();
  const [state, setState] = useState<RemoteState>({
    isPlaying: false,
    speed: 2,
    fontSize: 64,
    progressPercent: 0,
    scriptTitle: 'Conectando ao Teleprompter...',
    wordCount: 0,
    cuePoints: []
  });

  const remoteClientRef = useRef<RemoteClient | null>(null);
  const isPlayingRef = useRef(false);
  isPlayingRef.current = state.isPlaying;
  const detectedDevicesRef = useRef<string[]>([]);
  detectedDevicesRef.current = detectedMobileBluetoothDevices;
  const hasHostRef = useRef(false);

  // Synchronize roomCode if initialRoomCode prop changes
  useEffect(() => {
    if (initialRoomCode) {
      const clean = initialRoomCode.trim().toUpperCase();
      if (clean && clean !== roomCode) {
        setRoomCode(clean);
      }
    }
  }, [initialRoomCode]);

  // Real-time automatic orientation detection
  const orientationInfo = useOrientation();
  const [orientationNotice, setOrientationNotice] = useState<string | null>(null);
  const prevOrientationRef = useRef(orientationInfo.orientation);

  useEffect(() => {
    if (prevOrientationRef.current !== orientationInfo.orientation) {
      prevOrientationRef.current = orientationInfo.orientation;
      const msg = orientationInfo.isLandscape 
        ? '📱 Modo Horizontal: Layout Panorâmico Ativado'
        : '📱 Modo Vertical: Layout Padrão Ativado';
      setOrientationNotice(msg);
      const timer = setTimeout(() => setOrientationNotice(null), 2500);
      return () => clearTimeout(timer);
    }
  }, [orientationInfo.orientation, orientationInfo.isLandscape]);

  const vibrate = (ms = 35) => {
    if (typeof navigator !== 'undefined' && navigator.vibrate) {
      try {
        navigator.vibrate(ms);
      } catch {
        // Ignored
      }
    }
  };

  useEffect(() => {
    setIsConnecting(true);
    setConnectionHandshakeProgress(35);

    const client = new RemoteClient(roomCode, 'controller', {
      onCommand: (action) => {
        if (action === 'test_signal') {
          vibrate(80);
          setScanNotice('Sinal de teste recebido do Teleprompter!');
          setTimeout(() => setScanNotice(null), 4000);
        }
      },
      onState: (data) => {
        hasHostRef.current = true;
        setIsConnected(true);
        setHasHost(true);
        setIsConnecting(false);
        setConnectionHandshakeProgress(100);
        setState(prev => ({
          ...prev,
          isPlaying: data.isPlaying !== undefined ? data.isPlaying : prev.isPlaying,
          speed: data.speed !== undefined ? data.speed : prev.speed,
          fontSize: data.fontSize !== undefined ? data.fontSize : prev.fontSize,
          progressPercent: data.progressPercent !== undefined ? data.progressPercent : prev.progressPercent,
          scriptTitle: data.scriptTitle || prev.scriptTitle,
          wordCount: data.wordCount ?? prev.wordCount,
          cuePoints: data.cuePoints || prev.cuePoints,
          activeCue: data.activeCue
        }));
      },
      onStatus: (status) => {
        setIsConnected(status.isConnected);
        setHasHost(status.hasHost);
        setConnectionMode(status.mode);
        setRemoteStatus(status);
        if (status.hasHost) {
          hasHostRef.current = true;
          setIsConnecting(false);
          setConnectionHandshakeProgress(100);
        } else if (status.isConnected) {
          setConnectionHandshakeProgress(prev => Math.max(prev, 70));
          setState(prev => ({ ...prev, scriptTitle: 'Aguardando o Teleprompter conectar nesta sala...' }));
        }
      }
    });

    remoteClientRef.current = client;

    // Request immediate state sync
    client.sendCommand('request_sync');

    // Pede sync até o host responder; depois para (antes pedia para sempre,
    // forçando o host a ressincronizar a cada 2,5s sem necessidade).
    hasHostRef.current = false;
    const syncInterval = setInterval(() => {
      if (!hasHostRef.current) {
        client.sendCommand('request_sync');
      }
    }, 2500);

    return () => {
      clearInterval(syncInterval);
      client.destroy();
      remoteClientRef.current = null;
    };
  }, [roomCode]);

  const sendCommand = (action: string, payload: any = {}) => {
    vibrate();
    if (remoteClientRef.current) {
      remoteClientRef.current.sendCommand(action, payload);
    }
  };

  const handleReconnect = () => {
    vibrate(50);
    setIsConnecting(true);
    setConnectionHandshakeProgress(35);
    if (remoteClientRef.current) {
      remoteClientRef.current.forceReconnect();
    }
  };

  const handleScanSuccess = (scannedCode: string) => {
    if (scannedCode) {
      const clean = scannedCode.trim().toUpperCase();
      setIsConnecting(true);
      setConnectionHandshakeProgress(40);
      setScanNotice(`QR Code lido com sucesso! Sala: ${clean}`);
      setTimeout(() => setScanNotice(null), 5000);
      if (clean === roomCode) {
        remoteClientRef.current?.sendCommand('request_sync');
      } else {
        // Trocar o estado recria o cliente na sala nova (efeito acima)
        setRoomCode(clean);
      }
    }
  };

  // Report mobile device status and Bluetooth accessories to the host teleprompter
  const sendDeviceStatus = (bluetoothDevs: string[], lastSig?: any) => {
    if (remoteClientRef.current) {
      remoteClientRef.current.sendCommand('device_status_update', {
        id: mobileProfile.id,
        name: mobileProfile.name,
        deviceType: mobileProfile.deviceType,
        os: mobileProfile.os,
        browser: mobileProfile.browser,
        bluetoothConnected: bluetoothDevs.length > 0,
        bluetoothDevices: bluetoothDevs,
        lastSignal: lastSig
      });
    }
  };

  // Anuncia presença ao conectar e mantém heartbeat p/ o host expirar fantasmas
  useEffect(() => {
    if (!isConnected) return;
    sendDeviceStatus(detectedDevicesRef.current);
    const timer = setInterval(() => {
      sendDeviceStatus(detectedDevicesRef.current);
    }, 15_000);
    return () => clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isConnected, detectedMobileBluetoothDevices]);

  // Mobile Gamepad & Bluetooth Pedal Poller
  useEffect(() => {
    const prevPressed = new Map<string, boolean>();
    const interval = setInterval(() => {
      if (typeof navigator === 'undefined' || !navigator.getGamepads) return;
      const gamepads = navigator.getGamepads();
      const names: string[] = [];

      for (let i = 0; i < gamepads.length; i++) {
        const gp = gamepads[i];
        if (!gp || !gp.connected) continue;
        names.push(gp.id || `Pedal/Gamepad ${i + 1}`);
        if (!gp.buttons) continue;

        for (let b = 0; b < gp.buttons.length; b++) {
          const isPressed = !!gp.buttons[b]?.pressed;
          const key = `${i}:${b}`;
          const wasPressed = prevPressed.get(key) ?? false;
          prevPressed.set(key, isPressed);
          if (!isPressed || wasPressed) continue;

          vibrate(40);
          let action = 'toggle_play';
          if (b === 12) {
            action = 'speed_up';
            sendCommand('speed_up');
          } else if (b === 13) {
            action = 'speed_down';
            sendCommand('speed_down');
          } else if (b === 1) {
            action = 'restart';
            sendCommand('restart');
          } else {
            const nextPlay = !isPlayingRef.current;
            setState(prev => ({ ...prev, isPlaying: nextPlay }));
            sendCommand(nextPlay ? 'play' : 'pause');
          }
          sendDeviceStatus(names, { button: b, action, timestamp: Date.now(), source: 'gamepad' });
        }
      }

      if (names.join('|') !== detectedDevicesRef.current.join('|')) {
        setDetectedMobileBluetoothDevices(names);
      }
    }, 100);

    return () => clearInterval(interval);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Mobile Keyboard Bluetooth Pedal listener
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.repeat) return;
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return;
      const pedalKeys = ['Space', 'PageDown', 'PageUp', 'ArrowUp', 'ArrowDown'];
      if (pedalKeys.includes(e.code)) {
        e.preventDefault();
        vibrate(40);
        let action = 'toggle_play';
        if (e.code === 'Space' || e.code === 'PageDown') {
          action = 'toggle_play';
          const nextPlay = !isPlayingRef.current;
          setState(prev => ({ ...prev, isPlaying: nextPlay }));
          sendCommand(nextPlay ? 'play' : 'pause');
        } else if (e.code === 'ArrowUp' || e.code === 'PageUp') {
          action = 'speed_up';
          sendCommand('speed_up');
        } else if (e.code === 'ArrowDown') {
          action = 'speed_down';
          sendCommand('speed_down');
        }

        sendDeviceStatus(detectedDevicesRef.current, {
          button: e.code,
          action,
          timestamp: Date.now(),
          source: 'keyboard'
        });
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <div className="min-h-[100dvh] h-[100dvh] bg-[#07070A] text-white flex flex-col justify-between p-3 sm:p-6 pt-safe pb-safe select-none font-sans overflow-y-auto">
      {/* Toast Notification when rotating device */}
      {orientationNotice && (
        <div className="fixed top-3 sm:top-4 left-1/2 -translate-x-1/2 z-50 px-4 py-2 bg-amber-400 text-black text-xs font-bold rounded-full shadow-2xl pointer-events-none animate-in fade-in slide-in-from-top-2 pt-safe">
          {orientationNotice}
        </div>
      )}

      {/* Top Header */}
      <div className="flex items-center justify-between border-b border-gray-800/80 pb-2 shrink-0">
        <div className="flex items-center gap-2 sm:gap-3">
          {onExit && (
            <button 
              onClick={onExit}
              className="p-1.5 sm:p-2 bg-gray-800/80 hover:bg-gray-700 rounded-lg text-gray-300"
              title="Voltar"
            >
              <ArrowLeft size={18} />
            </button>
          )}
          <div>
            <div className="flex items-center gap-2">
              <Smartphone className="text-amber-500" size={16} />
              <h1 className="font-bold text-xs sm:text-base tracking-wide uppercase text-gray-100">Controle Remoto</h1>
            </div>
            <button 
              onClick={() => {
                const newCode = prompt('Digite o código da sala do Teleprompter:', roomCode);
                if (newCode && newCode.trim()) {
                  const clean = extractRoomCode(newCode);
                  if (clean) setRoomCode(clean);
                }
              }}
              className="text-[11px] sm:text-xs text-gray-400 hover:text-white transition-colors"
              title="Clique para alterar a sala de conexão"
            >
              Sala: <span className="text-amber-400 font-mono font-bold underline decoration-dotted">{roomCode}</span>
            </button>
          </div>
        </div>

        <div className="flex items-center gap-2">
          {/* Visual Signal Strength & Latency Monitor */}
          <RemoteLatencyIndicator
            status={remoteStatus}
            controllersCount={1}
            onOpenVerifier={() => setShowBluetoothVerifier(true)}
            isCompact={true}
          />

          {/* Orientation Live Recognition Badge */}
          <div className="flex items-center gap-1.5 px-2.5 py-1 bg-gray-900 border border-gray-800 rounded-full text-[11px] text-gray-300 font-medium">
            <Smartphone size={13} className={`transition-transform duration-300 ${orientationInfo.isLandscape ? 'rotate-90 text-amber-400' : 'text-amber-400'}`} />
            <span className="hidden sm:inline">{orientationInfo.isLandscape ? 'Horizontal (Gamepad)' : 'Vertical'}</span>
          </div>

          {!pwaState.isInstalled && (
            <button
              onClick={() => setShowInstallGuide(true)}
              className="flex items-center gap-1.5 px-2.5 sm:px-3 py-1 bg-amber-500/15 hover:bg-amber-500/25 border border-amber-500/40 text-amber-400 rounded-lg text-xs font-semibold transition-colors"
              title="Baixar / Instalar app no celular ou tablet"
            >
              <Download size={13} />
              <span className="hidden sm:inline">Baixar App</span>
            </button>
          )}

          <button
            onClick={() => setShowScannerModal(true)}
            className="flex items-center gap-1.5 px-2.5 sm:px-3 py-1 bg-amber-500 hover:bg-amber-400 active:bg-amber-600 text-black rounded-lg text-xs font-bold transition-all shadow-md cursor-pointer active:scale-95"
            title="Escanear QR Code de outro dispositivo"
          >
            <Camera size={13} />
            <span>Escanear QR</span>
          </button>

          <button
            onClick={() => setShowQrModal(true)}
            className="flex items-center gap-1.5 px-2.5 sm:px-3 py-1 bg-[#1A1B28] hover:bg-gray-800 border border-amber-500/30 text-amber-400 rounded-lg text-xs font-semibold transition-colors"
            title="Exibir QR Code para parear outro aparelho"
          >
            <QrCode size={14} />
            <span className="hidden sm:inline">Exibir QR</span>
          </button>

          <button
            onClick={() => setShowBluetoothVerifier(true)}
            className={`flex items-center gap-1.5 px-2.5 sm:px-3 py-1 rounded-lg text-xs font-semibold transition-colors border cursor-pointer active:scale-95 ${
              detectedMobileBluetoothDevices.length > 0
                ? 'bg-blue-950/80 border-blue-500/80 text-blue-300 shadow-sm'
                : 'bg-[#1A1B28] hover:bg-gray-800 border-gray-700 text-gray-300'
            }`}
            title="Verificador de Conexão Bluetooth & Pedal no Celular"
          >
            <Radio size={13} className={detectedMobileBluetoothDevices.length > 0 ? 'text-emerald-400 animate-pulse' : 'text-blue-400'} />
            <span className="hidden sm:inline">Bluetooth</span>
            {detectedMobileBluetoothDevices.length > 0 && (
              <span className="w-1.5 h-1.5 rounded-full bg-emerald-400 animate-pulse"></span>
            )}
          </button>

          <button
            onClick={handleReconnect}
            className="p-2 bg-gray-900 hover:bg-gray-800 border border-gray-800 rounded-lg text-gray-400 hover:text-white transition-colors"
            title="Atualizar / Reconectar controle"
          >
            <RefreshCw size={13} />
          </button>

          {isConnected && hasHost ? (
            <div className="flex items-center gap-1.5 px-2.5 py-1 bg-emerald-950/70 border border-emerald-600/60 rounded-full text-[11px] text-emerald-300 font-medium shadow-sm" title={`Conectado via ${connectionMode}`}>
              <span className="w-2 h-2 rounded-full bg-emerald-400 animate-pulse"></span>
              <span>Conectado</span>
              <span className="text-[9px] text-emerald-400/80 uppercase font-mono hidden sm:inline">({connectionMode})</span>
            </div>
          ) : isConnected && !hasHost ? (
            <div className="flex items-center gap-1.5 px-2.5 py-1 bg-amber-950/70 border border-amber-600/60 rounded-full text-[11px] text-amber-300 font-medium" title={`Modo: ${connectionMode}`}>
              <span className="w-2 h-2 rounded-full bg-amber-400"></span>
              <span>Aguardando Prompter</span>
            </div>
          ) : (
            <button
              onClick={handleReconnect}
              className="flex items-center gap-1.5 px-2.5 py-1 bg-red-950/70 border border-red-700/60 rounded-full text-[11px] text-red-300 font-medium hover:bg-red-900/60 transition-colors"
            >
              <WifiOff size={12} />
              Reconectar
            </button>
          )}
        </div>
      </div>

      {/* Visual Connection Handshake Alert / Toast */}
      {scanNotice && (
        <div className="bg-emerald-950/90 border border-emerald-500/50 rounded-xl p-3 mb-2 flex items-center justify-between text-xs text-emerald-300 animate-in slide-in-from-top-2">
          <div className="flex items-center gap-2">
            <CheckCircle size={16} className="text-emerald-400 shrink-0" />
            <span className="font-medium">{scanNotice}</span>
          </div>
          <button onClick={() => setScanNotice(null)} className="text-emerald-400 hover:text-white p-1">
            <X size={14} />
          </button>
        </div>
      )}

      {/* Connection Handshake Status Banner if not fully synced */}
      {(!hasHost || isConnecting || !isConnected) && (
        <div className="bg-[#121320] border border-amber-500/40 rounded-xl p-3 mb-3 shadow-lg animate-in fade-in">
          <div className="flex items-center justify-between mb-1.5">
            <div className="flex items-center gap-2">
              <span className={`w-2.5 h-2.5 rounded-full ${isConnected ? 'bg-amber-400' : 'bg-red-400'} animate-ping`} />
              <span className="text-xs font-bold text-amber-300">
                {isConnected && !hasHost 
                  ? `Conectado à sala ${roomCode} • Aguardando Teleprompter...` 
                  : isConnected && hasHost 
                  ? `Conectado à sala ${roomCode}`
                  : `Estabelecendo conexão na sala ${roomCode}...`}
              </span>
            </div>
            <span className="text-xs font-mono font-bold text-amber-400">
              {isConnected && hasHost ? '100%' : `${connectionHandshakeProgress}%`}
            </span>
          </div>
          
          {/* Visual Connection Handshake Progress Bar */}
          <div className="w-full bg-gray-900 rounded-full h-2 overflow-hidden border border-gray-800">
            <div 
              className="h-full bg-gradient-to-r from-amber-500 to-amber-300 transition-all duration-300"
              style={{ width: `${isConnected && hasHost ? 100 : connectionHandshakeProgress}%` }}
            />
          </div>

          <div className="flex flex-col sm:flex-row sm:items-center justify-between mt-2 text-[11px] text-gray-400 gap-2">
            <span>Abra o Teleprompter em outro aparelho ou aba com a mesma sala <strong className="text-amber-300 font-mono">{roomCode}</strong>.</span>
            <div className="flex gap-2 shrink-0">
              <button
                onClick={handleReconnect}
                className="px-2.5 py-1 bg-amber-500/20 hover:bg-amber-500/30 border border-amber-500/40 text-amber-300 rounded-lg font-bold text-[10px] transition cursor-pointer"
              >
                Reconectar
              </button>
              <button
                onClick={() => setShowScannerModal(true)}
                className="px-2.5 py-1 bg-gray-800 hover:bg-gray-700 text-gray-200 rounded-lg font-bold text-[10px] transition cursor-pointer"
              >
                Escanear QR
              </button>
            </div>
          </div>
        </div>
      )}

      {orientationInfo.isLandscape ? (
        /* Landscape Ergonomic Gamepad Layout: Left (Play + Nav) / Right (Info + Speed/Font Dials) */
        <div className="grid grid-cols-2 gap-4 my-auto py-2 items-center">
          {/* Left Column: Big Play/Pause + Navigation Jump Buttons */}
          <div className="flex flex-col items-center justify-center gap-3">
            <button
              onClick={() => {
                const nextPlaying = !state.isPlaying;
                setState(prev => ({ ...prev, isPlaying: nextPlaying }));
                sendCommand(nextPlaying ? 'play' : 'pause');
              }}
              disabled={!isConnected}
              className={`w-28 h-28 sm:w-36 sm:h-36 rounded-full flex flex-col items-center justify-center shadow-2xl transition-all duration-200 active:scale-95 border-4 ${
                state.isPlaying
                  ? 'bg-amber-500/20 border-amber-500 text-amber-400 hover:bg-amber-500/30 ring-8 ring-amber-500/10'
                  : 'bg-emerald-600/30 border-emerald-500 text-emerald-300 hover:bg-emerald-600/40'
              }`}
            >
              {state.isPlaying ? (
                <>
                  <Pause size={42} className="fill-current mb-0.5" />
                  <span className="text-[10px] font-bold tracking-widest uppercase">Pausar</span>
                </>
              ) : (
                <>
                  <Play size={42} className="fill-current ml-1 mb-0.5" />
                  <span className="text-[10px] font-bold tracking-widest uppercase">Rolar Texto</span>
                </>
              )}
            </button>

            {/* Quick Navigation Jump Bar */}
            <div className="grid grid-cols-3 gap-2 w-full max-w-xs">
              <button
                onClick={() => sendCommand('rewind')}
                className="py-2 px-1 bg-gray-900 border border-gray-800 hover:bg-gray-800 active:bg-gray-700 rounded-lg flex flex-col items-center justify-center text-gray-300 transition-colors"
                title="-5 segundos"
              >
                <Rewind size={16} className="mb-0.5" />
                <span className="text-[10px] font-medium">-5s</span>
              </button>

              <button
                onClick={() => {
                  setState(prev => ({ ...prev, progressPercent: 0, isPlaying: false }));
                  sendCommand('restart');
                }}
                className="py-2 px-1 bg-gray-900 border border-gray-800 hover:bg-gray-800 active:bg-gray-700 rounded-lg flex flex-col items-center justify-center text-red-300 transition-colors"
                title="Voltar ao início"
              >
                <RotateCcw size={16} className="mb-0.5 text-red-400" />
                <span className="text-[10px] font-medium">Início</span>
              </button>

              <button
                onClick={() => sendCommand('fast_forward')}
                className="py-2 px-1 bg-gray-900 border border-gray-800 hover:bg-gray-800 active:bg-gray-700 rounded-lg flex flex-col items-center justify-center text-gray-300 transition-colors"
                title="+5 segundos"
              >
                <FastForward size={16} className="mb-0.5" />
                <span className="text-[10px] font-medium">+5s</span>
              </button>
            </div>
          </div>

          {/* Right Column: Script Title + Progress + Speed & Font Dials */}
          <div className="flex flex-col gap-2.5">
            {/* Script Info Card */}
            <div className="bg-[#13141C] border border-gray-800 rounded-xl p-3 shadow-lg">
              <div className="flex justify-between items-start mb-1.5">
                <div className="flex-1 mr-2">
                  <span className="text-[9px] uppercase font-bold tracking-wider text-gray-400">Roteiro em Exibição</span>
                  <h2 className="text-sm font-bold text-white truncate max-w-[200px]">
                    {state.scriptTitle}
                  </h2>
                </div>
                <div className="text-right shrink-0">
                  <span className="text-[9px] uppercase font-bold tracking-wider text-amber-400/90">Posição da Leitura</span>
                  <p className="text-sm font-mono font-bold text-white">{Math.round(state.progressPercent)}% <span className="text-[10px] text-gray-400 font-normal">lido</span></p>
                </div>
              </div>

              {/* Progress Bar */}
              <div className="w-full bg-gray-800/80 rounded-full h-1.5 overflow-hidden">
                <div 
                  className="bg-gradient-to-r from-amber-600 to-amber-400 h-full transition-all duration-300"
                  style={{ width: `${Math.min(100, Math.max(0, state.progressPercent))}%` }}
                />
              </div>
            </div>

            {/* Dials: Speed & Font Size */}
            <div className="grid grid-cols-2 gap-2">
              {/* Speed Adjustment */}
              <div className="bg-[#13141C] border border-gray-800/80 rounded-xl p-2.5 flex flex-col justify-between">
                <div className="flex justify-between items-center mb-1.5">
                  <span className="text-[10px] font-bold text-gray-400 uppercase">Velocidade</span>
                  <span className="text-xs font-mono font-bold text-amber-400">{state.speed}x</span>
                </div>
                <div className="grid grid-cols-2 gap-1.5">
                  <button
                    onClick={() => {
                      const nextSpeed = Math.max(0.5, +(state.speed - 0.5).toFixed(1));
                      setState(prev => ({ ...prev, speed: nextSpeed }));
                      sendCommand('speed_down');
                    }}
                    className="py-2 bg-gray-800 hover:bg-gray-700 active:bg-gray-600 rounded-lg flex items-center justify-center text-gray-200 font-bold transition-colors"
                  >
                    <Minus size={16} />
                  </button>
                  <button
                    onClick={() => {
                      const nextSpeed = Math.min(10, +(state.speed + 0.5).toFixed(1));
                      setState(prev => ({ ...prev, speed: nextSpeed }));
                      sendCommand('speed_up');
                    }}
                    className="py-2 bg-amber-600/30 border border-amber-600/50 hover:bg-amber-600/50 active:bg-amber-600 rounded-lg flex items-center justify-center text-amber-300 font-bold transition-colors"
                  >
                    <Plus size={16} />
                  </button>
                </div>
              </div>

              {/* Font Size Adjustment */}
              <div className="bg-[#13141C] border border-gray-800/80 rounded-xl p-2.5 flex flex-col justify-between">
                <div className="flex justify-between items-center mb-1.5">
                  <span className="text-[10px] font-bold text-gray-400 uppercase">Tam. Fonte</span>
                  <span className="text-xs font-mono font-bold text-indigo-400">{state.fontSize}px</span>
                </div>
                <div className="grid grid-cols-2 gap-1.5">
                  <button
                    onClick={() => {
                      const nextFont = Math.max(20, state.fontSize - 4);
                      setState(prev => ({ ...prev, fontSize: nextFont }));
                      sendCommand('font_down');
                    }}
                    className="py-2 bg-gray-800 hover:bg-gray-700 active:bg-gray-600 rounded-lg flex items-center justify-center text-gray-200 font-bold transition-colors"
                  >
                    <Minus size={16} />
                  </button>
                  <button
                    onClick={() => {
                      const nextFont = Math.min(150, state.fontSize + 4);
                      setState(prev => ({ ...prev, fontSize: nextFont }));
                      sendCommand('font_up');
                    }}
                    className="py-2 bg-indigo-600/30 border border-indigo-600/50 hover:bg-indigo-600/50 active:bg-indigo-600 rounded-lg flex items-center justify-center text-indigo-300 font-bold transition-colors"
                  >
                    <Plus size={16} />
                  </button>
                </div>
              </div>
            </div>
          </div>
        </div>
      ) : (
        /* Portrait Stack Layout */
        <>
          {/* Script Info Card */}
          <div className="my-3 bg-[#13141C] border border-gray-800 rounded-xl p-4 shadow-lg">
            <div className="flex justify-between items-start mb-2">
              <div className="flex-1 mr-2">
                <span className="text-[10px] uppercase font-bold tracking-wider text-gray-400">Roteiro em Exibição</span>
                <h2 className="text-base sm:text-lg font-bold text-white truncate max-w-[260px] sm:max-w-md">
                  {state.scriptTitle}
                </h2>
              </div>
              <div className="text-right shrink-0">
                <span className="text-[10px] uppercase font-bold tracking-wider text-amber-400/90">Posição da Leitura</span>
                <p className="text-base font-mono font-bold text-white">{Math.round(state.progressPercent)}% <span className="text-xs text-gray-400 font-normal">do texto</span></p>
              </div>
            </div>

            {/* Progress Bar */}
            <div className="w-full bg-gray-800/80 rounded-full h-2 overflow-hidden">
              <div 
                className="bg-gradient-to-r from-amber-600 to-amber-400 h-full transition-all duration-300"
                style={{ width: `${Math.min(100, Math.max(0, state.progressPercent))}%` }}
              />
            </div>
            <div className="flex justify-between items-center text-[10px] text-gray-400 mt-1.5 font-medium">
              <span>Início do texto</span>
              <span className="text-amber-400/80">{state.isPlaying ? '• Rolando texto •' : 'Texto pausado'}</span>
              <span>Fim do texto</span>
            </div>
          </div>

          {/* Primary Big Action: PLAY / PAUSE */}
          <div className="my-auto flex flex-col items-center justify-center py-4">
            <button
              onClick={() => {
                const nextPlaying = !state.isPlaying;
                setState(prev => ({ ...prev, isPlaying: nextPlaying }));
                sendCommand(nextPlaying ? 'play' : 'pause');
                if (!isConnected) {
                  handleReconnect();
                }
              }}
              className={`w-36 h-36 sm:w-44 sm:h-44 rounded-full flex flex-col items-center justify-center shadow-2xl transition-all duration-200 active:scale-95 border-4 cursor-pointer ${
                state.isPlaying
                  ? 'bg-amber-500/20 border-amber-500 text-amber-400 hover:bg-amber-500/30 ring-8 ring-amber-500/10'
                  : 'bg-emerald-600/30 border-emerald-500 text-emerald-300 hover:bg-emerald-600/40'
              }`}
            >
              {state.isPlaying ? (
                <>
                  <Pause size={56} className="fill-current mb-1" />
                  <span className="text-xs font-bold tracking-widest uppercase">Pausar</span>
                </>
              ) : (
                <>
                  <Play size={56} className="fill-current ml-2 mb-1" />
                  <span className="text-xs font-bold tracking-widest uppercase">Rolar Texto</span>
                </>
              )}
            </button>
            <p className="text-xs text-gray-400 mt-4 font-medium">
              {state.isPlaying ? 'Texto em reprodução • Toque para pausar' : 'Teleprompter parado • Toque para rolar'}
            </p>
          </div>

          {/* Control Dials Grid */}
          <div className="grid grid-cols-2 gap-3 mb-3">
            {/* Speed Adjustment */}
            <div className="bg-[#13141C] border border-gray-800/80 rounded-xl p-3 flex flex-col justify-between">
              <div className="flex justify-between items-center mb-2">
                <span className="text-xs font-bold text-gray-400 uppercase">Velocidade</span>
                <span className="text-base font-mono font-bold text-amber-400">{state.speed}x</span>
              </div>
              <div className="grid grid-cols-2 gap-2">
                <button
                  onClick={() => {
                    const nextSpeed = Math.max(0.5, +(state.speed - 0.5).toFixed(1));
                    setState(prev => ({ ...prev, speed: nextSpeed }));
                    sendCommand('speed_down');
                  }}
                  className="py-3 bg-gray-800 hover:bg-gray-700 active:bg-gray-600 rounded-lg flex items-center justify-center text-gray-200 font-bold transition-colors"
                  title="Diminuir Velocidade"
                >
                  <Minus size={20} />
                </button>
                <button
                  onClick={() => {
                    const nextSpeed = Math.min(10, +(state.speed + 0.5).toFixed(1));
                    setState(prev => ({ ...prev, speed: nextSpeed }));
                    sendCommand('speed_up');
                  }}
                  className="py-3 bg-amber-600/30 border border-amber-600/50 hover:bg-amber-600/50 active:bg-amber-600 rounded-lg flex items-center justify-center text-amber-300 font-bold transition-colors"
                  title="Aumentar Velocidade"
                >
                  <Plus size={20} />
                </button>
              </div>
            </div>

            {/* Font Size Adjustment */}
            <div className="bg-[#13141C] border border-gray-800/80 rounded-xl p-3 flex flex-col justify-between">
              <div className="flex justify-between items-center mb-2">
                <span className="text-xs font-bold text-gray-400 uppercase">Tamanho Fonte</span>
                <span className="text-base font-mono font-bold text-indigo-400">{state.fontSize}px</span>
              </div>
              <div className="grid grid-cols-2 gap-2">
                <button
                  onClick={() => {
                    const nextFont = Math.max(20, state.fontSize - 4);
                    setState(prev => ({ ...prev, fontSize: nextFont }));
                    sendCommand('font_down');
                  }}
                  className="py-3 bg-gray-800 hover:bg-gray-700 active:bg-gray-600 rounded-lg flex items-center justify-center text-gray-200 font-bold transition-colors"
                  title="Diminuir Fonte"
                >
                  <Minus size={20} />
                </button>
                <button
                  onClick={() => {
                    const nextFont = Math.min(150, state.fontSize + 4);
                    setState(prev => ({ ...prev, fontSize: nextFont }));
                    sendCommand('font_up');
                  }}
                  className="py-3 bg-indigo-600/30 border border-indigo-600/50 hover:bg-indigo-600/50 active:bg-indigo-600 rounded-lg flex items-center justify-center text-indigo-300 font-bold transition-colors"
                  title="Aumentar Fonte"
                >
                  <Plus size={20} />
                </button>
              </div>
            </div>
          </div>

          {/* Navigation Jump Bar */}
          <div className="grid grid-cols-3 gap-2">
            <button
              onClick={() => sendCommand('rewind')}
              className="py-3 px-2 bg-gray-900 border border-gray-800 hover:bg-gray-800 active:bg-gray-700 rounded-xl flex flex-col items-center justify-center text-gray-300 transition-colors"
            >
              <Rewind size={20} className="mb-1" />
              <span className="text-[11px] font-medium">-5 segundos</span>
            </button>

            <button
              onClick={() => {
                setState(prev => ({ ...prev, progressPercent: 0, isPlaying: false }));
                sendCommand('restart');
              }}
              className="py-3 px-2 bg-gray-900 border border-gray-800 hover:bg-gray-800 active:bg-gray-700 rounded-xl flex flex-col items-center justify-center text-red-300 transition-colors"
            >
              <RotateCcw size={20} className="mb-1 text-red-400" />
              <span className="text-[11px] font-medium">Voltar ao Início</span>
            </button>

            <button
              onClick={() => sendCommand('fast_forward')}
              className="py-3 px-2 bg-gray-900 border border-gray-800 hover:bg-gray-800 active:bg-gray-700 rounded-xl flex flex-col items-center justify-center text-gray-300 transition-colors"
            >
              <FastForward size={20} className="mb-1" />
              <span className="text-[11px] font-medium">+5 segundos</span>
            </button>
          </div>
        </>
      )}

      <RemotePairModal
        isOpen={showQrModal}
        onClose={() => setShowQrModal(false)}
        roomCode={roomCode}
        onChangeRoomCode={(newCode) => setRoomCode(newCode)}
        controllersCount={isConnected ? 1 : 0}
      />

      {/* QR Scanner Modal for Scanning Teleprompter Screen */}
      <QrScannerModal
        isOpen={showScannerModal}
        onClose={() => setShowScannerModal(false)}
        onScanSuccess={handleScanSuccess}
      />

      {/* Install Guide Modal */}
      <InstallGuideModal
        isOpen={showInstallGuide}
        onClose={() => setShowInstallGuide(false)}
        pwaState={pwaState}
      />

      {/* Bluetooth & Pedal Verifier Modal */}
      <BluetoothVerifierModal
        isOpen={showBluetoothVerifier}
        onClose={() => setShowBluetoothVerifier(false)}
        roomCode={roomCode}
        controllersCount={isConnected ? 1 : 0}
        connectedMobileDevices={[{
          id: mobileProfile.id,
          name: mobileProfile.name,
          deviceType: mobileProfile.deviceType,
          os: mobileProfile.os,
          browser: mobileProfile.browser,
          connectedAt: Date.now(),
          lastSeen: Date.now(),
          bluetoothConnected: detectedMobileBluetoothDevices.length > 0,
          bluetoothDevices: detectedMobileBluetoothDevices
        }]}
        onOpenQrPair={() => {
          setShowBluetoothVerifier(false);
          setShowQrModal(true);
        }}
        onSendTestSignal={() => {
          vibrate(50);
          sendCommand('play');
        }}
      />
    </div>
  );
}
