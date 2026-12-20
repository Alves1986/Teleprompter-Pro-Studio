import express from 'express';
import http from 'http';
import path from 'path';
import { WebSocketServer, WebSocket } from 'ws';
import { createServer as createViteServer } from 'vite';
import { GoogleGenAI } from '@google/genai';

let aiClient: GoogleGenAI | null = null;
function getGenAI(): GoogleGenAI {
  const key = process.env.GEMINI_API_KEY;
  if (!key) {
    throw new Error('GEMINI_API_KEY is not configured on the server.');
  }
  if (!aiClient) {
    aiClient = new GoogleGenAI({ apiKey: key });
  }
  return aiClient;
}

interface RoomClient {
  ws: WebSocket;
  role: 'host' | 'controller';
  clientId: string;
  isAlive: boolean;
}

// Código de sala: 3-24 chars alfanuméricos/hífen (formato gerado: STUDIO-XXXXXX)
const ROOM_CODE_RE = /^[A-Z0-9][A-Z0-9_-]{2,23}$/;
const normalizeRoom = (value: unknown): string | null => {
  if (typeof value !== 'string') return null;
  const room = value.trim().toUpperCase();
  return ROOM_CODE_RE.test(room) ? room : null;
};
const normalizeClientId = (value: unknown): string =>
  typeof value === 'string' && value.length > 0 && value.length <= 80
    ? value
    : `anon_${Date.now()}_${Math.random().toString(36).substring(2, 8)}`;

// Rate limit simples por IP (janela fixa em memória)
const rateBuckets = new Map<string, { count: number; resetAt: number }>();
const rateLimited = (key: string, limit: number, windowMs: number): boolean => {
  const now = Date.now();
  const bucket = rateBuckets.get(key);
  if (!bucket || now >= bucket.resetAt) {
    rateBuckets.set(key, { count: 1, resetAt: now + windowMs });
    return false;
  }
  bucket.count++;
  return bucket.count > limit;
};

async function startServer() {
  const app = express();
  const server = http.createServer(app);
  const PORT = Number(process.env.PORT) || 3000;

  let listenRetries = 0;
  server.on('error', (err: any) => {
    if (err.code === 'EADDRINUSE' && listenRetries < 10) {
      listenRetries++;
      console.warn(`Port ${PORT} in use, retrying in 1s... (${listenRetries}/10)`);
      setTimeout(() => {
        try {
          server.close();
        } catch (_) {}
        server.listen(PORT, '0.0.0.0');
      }, 1000);
    } else {
      console.error('Server error:', err);
      process.exit(1);
    }
  });

  const cleanShutdown = () => {
    const forceExit = setTimeout(() => process.exit(0), 3000);
    forceExit.unref?.();
    try {
      for (const client of wss.clients) {
        try { client.close(1001, 'server_shutdown'); } catch {}
      }
      wss.close();
      server.close(() => {
        process.exit(0);
      });
    } catch (_) {
      process.exit(0);
    }
  };

  process.on('SIGTERM', cleanShutdown);
  process.on('SIGINT', cleanShutdown);

  app.use(express.json({ limit: '128kb' }));
  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    next();
  });

  // Real-Time Remote Control WebSocket Server & REST Fallback
  const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });
  const rooms = new Map<string, RoomClient[]>();
  const roomStates = new Map<string, { state: any; updatedAt: number }>();
  const roomCommands = new Map<string, { id: number; cmdId?: string; action: string; payload: any; timestamp: number }[]>();
  let commandCounter = 1;

  interface ActiveSession {
    clientId: string;
    role: 'host' | 'controller';
    lastSeen: number;
  }
  const roomSessions = new Map<string, Map<string, ActiveSession>>();
  const recentlyForwardedCmds = new Set<string>();

  // Handle HTTP Upgrade explicitly so Vite or proxy doesn't drop it
  server.on('upgrade', (request, socket, head) => {
    try {
      const url = new URL(request.url || '', `http://${request.headers.host || 'localhost'}`);
      if (url.pathname !== '/ws-remote') {
        socket.destroy();
        return;
      }
      const ip = request.socket.remoteAddress || 'unknown';
      if (rateLimited(`ws:${ip}`, 60, 60_000)) {
        socket.destroy();
        return;
      }
      wss.handleUpgrade(request, socket, head, (ws) => {
        wss.emit('connection', ws, request);
      });
    } catch (e) {
      console.error('WS upgrade error:', e);
      socket.destroy();
    }
  });

  const updateSession = (room: string, clientId: string, role: 'host' | 'controller') => {
    if (!room || !clientId) return;
    if (!roomSessions.has(room)) {
      roomSessions.set(room, new Map());
    }
    roomSessions.get(room)!.set(clientId, { clientId, role, lastSeen: Date.now() });
  };

  const cleanSessions = (room: string) => {
    const sessions = roomSessions.get(room);
    if (!sessions) return;
    const now = Date.now();
    for (const [id, s] of sessions.entries()) {
      if (now - s.lastSeen > 12000) {
        sessions.delete(id);
      }
    }
  };

  const getRoomControllersCount = (roomCode: string) => {
    cleanSessions(roomCode);
    const sessions = roomSessions.get(roomCode);
    const sessionControllers = sessions 
      ? Array.from(sessions.values()).filter(s => s.role === 'controller').length 
      : 0;
    const wsControllers = (rooms.get(roomCode) || [])
      .filter(c => c.role === 'controller' && c.ws.readyState === WebSocket.OPEN).length;
    return Math.max(wsControllers, sessionControllers);
  };

  const getRoomHasHost = (roomCode: string) => {
    cleanSessions(roomCode);
    const sessions = roomSessions.get(roomCode);
    const sessionHost = sessions 
      ? Array.from(sessions.values()).some(s => s.role === 'host') 
      : false;
    const wsHost = (rooms.get(roomCode) || [])
      .some(c => c.role === 'host' && c.ws.readyState === WebSocket.OPEN);
    return wsHost || sessionHost;
  };

  const broadcastToRoom = (roomCode: string, payload: any) => {
    const clients = rooms.get(roomCode);
    if (!clients) return;
    const msg = JSON.stringify(payload);
    for (const client of clients) {
      if (client.ws.readyState === WebSocket.OPEN && client.ws.bufferedAmount < 1024 * 1024) {
        client.ws.send(msg);
      }
    }
  };

  const forwardToRole = (roomCode: string, targetRole: 'host' | 'controller', payload: any) => {
    const clients = rooms.get(roomCode);
    if (!clients) return;
    const msg = JSON.stringify(payload);
    for (const client of clients) {
      if (client.role === targetRole && client.ws.readyState === WebSocket.OPEN && client.ws.bufferedAmount < 1024 * 1024) {
        client.ws.send(msg);
      }
    }
  };

  // Remove um socket de uma sala e avisa quem ficou
  const leaveRoom = (room: string, ws: WebSocket, clientId: string) => {
    if (!room) return;
    const list = (rooms.get(room) || []).filter(c => c.ws !== ws);
    if (list.length > 0) rooms.set(room, list);
    else rooms.delete(room);
    if (clientId && roomSessions.has(room)) {
      roomSessions.get(room)!.delete(clientId);
    }
    broadcastToRoom(room, {
      type: 'room_status',
      controllersCount: getRoomControllersCount(room),
      hasHost: getRoomHasHost(room),
      room
    });
  };

  // Enfileira comando p/ host em polling, sem duplicar request_sync
  // e sem guardar comando velho (TTL aplicado na leitura do poll).
  const enqueueCommand = (room: string, cmdId: string, action: string, payload: any) => {
    if (!roomCommands.has(room)) roomCommands.set(room, []);
    const q = roomCommands.get(room)!;
    if (action === 'request_sync') {
      const idx = q.findIndex(c => c.action === 'request_sync');
      if (idx >= 0) q.splice(idx, 1);
    }
    const cmdObj = { id: commandCounter++, cmdId, action, payload, timestamp: Date.now() };
    q.push(cmdObj);
    while (q.length > 30) q.shift();
    return cmdObj;
  };

  wss.on('connection', (ws) => {
    let currentRoom = '';
    let currentRole: 'host' | 'controller' = 'controller';
    let currentClientId = '';
    let joined = false;

    const client: RoomClient = { ws, role: 'controller', clientId: '', isAlive: true };
    ws.on('pong', () => { client.isAlive = true; });

    ws.on('message', (raw) => {
      try {
        const data = JSON.parse(raw.toString());
        if (!data || typeof data !== 'object') return;

        if (data.type === 'ping') {
          if (joined && currentClientId) {
            updateSession(currentRoom, currentClientId, currentRole);
          }
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({
              type: 'pong',
              pingId: data.pingId,
              sendTime: typeof data.sendTime === 'number' ? data.sendTime : Date.now()
            }));
          }
          return;
        }

        if (data.type === 'peer_ping' || data.type === 'peer_pong') {
          if (joined) {
            forwardToRole(currentRoom, currentRole === 'host' ? 'controller' : 'host', data);
          }
          return;
        }

        if (data.type === 'join') {
          const room = normalizeRoom(data.room);
          if (!room) {
            ws.send(JSON.stringify({ type: 'error', error: 'invalid_room' }));
            return;
          }
          const role: 'host' | 'controller' = data.role === 'host' ? 'host' : 'controller';
          const clientId = normalizeClientId(data.clientId);

          // Troca de sala/papel: sai da sala anterior antes de entrar na nova
          // (antes o socket continuava recebendo comandos da sala antiga).
          if (joined && (currentRoom !== room || currentClientId !== clientId)) {
            leaveRoom(currentRoom, ws, currentClientId);
          } else if (joined) {
            // Re-join na mesma sala: remove a entrada anterior deste socket
            const list = (rooms.get(room) || []).filter(c => c.ws !== ws);
            rooms.set(room, list);
          }

          currentRoom = room;
          currentRole = role;
          currentClientId = clientId;
          joined = true;
          client.role = role;
          client.clientId = clientId;

          updateSession(currentRoom, currentClientId, currentRole);

          if (!rooms.has(currentRoom)) rooms.set(currentRoom, []);
          const list = rooms.get(currentRoom)!;
          if (currentRole === 'host') {
            // Um host por sala: o anterior é desconectado de verdade,
            // não só removido da lista (ele continuava podendo mandar sync).
            for (const other of list.filter(c => c.role === 'host' && c.ws !== ws)) {
              try { other.ws.close(4001, 'host_replaced'); } catch {}
            }
            rooms.set(currentRoom, list.filter(c => c.role !== 'host' || c.ws === ws));
          }
          rooms.get(currentRoom)!.push(client);

          broadcastToRoom(currentRoom, {
            type: 'room_status',
            controllersCount: getRoomControllersCount(currentRoom),
            hasHost: getRoomHasHost(currentRoom),
            room: currentRoom
          });

          if (currentRole === 'controller') {
            if (roomStates.has(currentRoom) && ws.readyState === WebSocket.OPEN) {
              ws.send(JSON.stringify(roomStates.get(currentRoom)!.state));
            }
            forwardToRole(currentRoom, 'host', { type: 'request_sync' });
            enqueueCommand(currentRoom, `sync_req_${Date.now()}`, 'request_sync', {});
          } else if (roomStates.has(currentRoom)) {
            forwardToRole(currentRoom, 'controller', roomStates.get(currentRoom)!.state);
          }
          return;
        }

        // Daqui em diante só quem fez join, e cada papel só faz o seu papel:
        // controller não injeta sync_state, host não comanda a si mesmo.
        if (!joined) return;

        if (data.type === 'sync_state') {
          if (currentRole !== 'host') return;
          updateSession(currentRoom, currentClientId, 'host');
          roomStates.set(currentRoom, { state: data, updatedAt: Date.now() });
          forwardToRole(currentRoom, 'controller', data);
        } else if (data.type === 'command') {
          if (typeof data.action !== 'string' || data.action.length > 64) return;
          const cmdId = typeof data.cmdId === 'string' && data.cmdId.length <= 80
            ? data.cmdId
            : `cmd_${Date.now()}_${commandCounter}`;

          if (currentRole === 'controller') {
            updateSession(currentRoom, currentClientId, 'controller');
            enqueueCommand(currentRoom, cmdId, data.action, data.payload);
            recentlyForwardedCmds.add(cmdId);
            setTimeout(() => recentlyForwardedCmds.delete(cmdId), 6000);
            forwardToRole(currentRoom, 'host', { ...data, cmdId });
          } else if (data.action === 'test_signal') {
            // Único comando do host: sinal de teste para os controles
            forwardToRole(currentRoom, 'controller', { ...data, cmdId });
          }
        }
      } catch (err) {
        console.error('WS parse error:', err);
      }
    });

    ws.on('close', () => {
      if (joined) leaveRoom(currentRoom, ws, currentClientId);
      joined = false;
    });
    ws.on('error', () => {
      try { ws.close(); } catch {}
    });
  });

  // Heartbeat: derruba socket morto (celular que sumiu da rede) e
  // limpa salas/estados expirados para não vazar memória nem estado velho.
  const maintenanceInterval = setInterval(() => {
    for (const [room, clients] of rooms.entries()) {
      for (const client of clients) {
        if (!client.isAlive) {
          try { client.ws.terminate(); } catch {}
        } else {
          client.isAlive = false;
          try { client.ws.ping(); } catch {}
        }
      }
      if (clients.length === 0) rooms.delete(room);
    }
    const now = Date.now();
    for (const [room, entry] of roomStates.entries()) {
      if (now - entry.updatedAt > 30 * 60_000 && !getRoomHasHost(room)) {
        roomStates.delete(room);
        roomCommands.delete(room);
        roomSessions.delete(room);
      }
    }
    for (const [key, bucket] of rateBuckets.entries()) {
      if (now >= bucket.resetAt) rateBuckets.delete(key);
    }
  }, 30_000);
  maintenanceInterval.unref?.();

  // REST API: Remote Control Fallback Endpoints
  // Rate limit generoso p/ polling legítimo (1,5s), mas barra brute-force de código
  const remoteRateLimit = (req: any, res: any, next: any) => {
    const ip = req.ip || req.socket?.remoteAddress || 'unknown';
    if (rateLimited(`remote:${ip}`, 600, 60_000)) {
      return res.status(429).json({ error: 'Muitas requisições. Tente novamente em instantes.' });
    }
    next();
  };
  app.use('/api/remote', remoteRateLimit);

  app.post('/api/remote/join', (req, res) => {
    const room = normalizeRoom(req.body?.room);
    if (!room) return res.status(400).json({ error: 'room inválido' });
    const role = req.body?.role === 'host' ? 'host' : 'controller';
    const clientId = normalizeClientId(req.body?.clientId);

    updateSession(room, clientId, role);

    if (role === 'controller') {
      forwardToRole(room, 'host', { type: 'request_sync' });
      enqueueCommand(room, `sync_req_${Date.now()}`, 'request_sync', {});
    }

    res.json({
      ok: true,
      lastCommandId: commandCounter - 1,
      room,
      role,
      hasHost: getRoomHasHost(room),
      controllersCount: getRoomControllersCount(room),
      state: roomStates.get(room)?.state || null
    });
  });

  app.post('/api/remote/sync', (req, res) => {
    const room = normalizeRoom(req.body?.room);
    if (!room) return res.status(400).json({ error: 'room inválido' });
    const state = req.body?.state;
    if (!state || typeof state !== 'object') {
      return res.status(400).json({ error: 'state inválido' });
    }
    // Só aceita sync de quem é host conhecido da sala (sessão ou WS).
    // Sem isso, qualquer um com o código injetava estado falso nos controles.
    const clientId = normalizeClientId(req.body?.clientId);
    const session = roomSessions.get(room)?.get(clientId);
    const wsHost = (rooms.get(room) || []).some(c => c.role === 'host' && c.clientId === clientId);
    // Sala sem host conhecido: o primeiro sync reivindica o papel (corrida
    // join/sync do cliente). Com host ativo, só ele sincroniza.
    const roomHasKnownHost = wsHost || Array.from(roomSessions.get(room)?.values() ?? []).some(x => x.role === 'host');
    if (session?.role !== 'host' && !wsHost && roomHasKnownHost) {
      return res.status(403).json({ error: 'Apenas o host da sala pode sincronizar estado.' });
    }

    updateSession(room, clientId, 'host');
    roomStates.set(room, { state, updatedAt: Date.now() });
    forwardToRole(room, 'controller', state);
    res.json({ ok: true });
  });

  app.post('/api/remote/command', (req, res) => {
    const room = normalizeRoom(req.body?.room);
    const action = req.body?.action;
    if (!room || typeof action !== 'string' || action.length > 64) {
      return res.status(400).json({ error: 'room e action válidos são obrigatórios' });
    }
    const payload = req.body?.payload;
    const cmdId = typeof req.body?.cmdId === 'string' && req.body.cmdId.length <= 80
      ? req.body.cmdId
      : `cmd_${Date.now()}_${commandCounter}`;
    const clientId = normalizeClientId(req.body?.clientId);
    const role = req.body?.role === 'host' ? 'host' : 'controller';
    const alreadySentViaWs = Boolean(req.body?.alreadySentViaWs);

    if (role === 'host') {
      // Host só manda sinal de teste para os controles
      if (action !== 'test_signal') {
        return res.status(403).json({ error: 'Host não envia comandos de controle.' });
      }
      if (!alreadySentViaWs) {
        forwardToRole(room, 'controller', { type: 'command', cmdId, action, payload });
      }
      return res.json({ ok: true });
    }

    updateSession(room, clientId, 'controller');
    const cmdObj = enqueueCommand(room, cmdId, action, payload);

    if (!alreadySentViaWs && !recentlyForwardedCmds.has(cmdId)) {
      recentlyForwardedCmds.add(cmdId);
      setTimeout(() => recentlyForwardedCmds.delete(cmdId), 6000);
      forwardToRole(room, 'host', {
        ...(payload && typeof payload === 'object' ? payload : {}),
        type: 'command',
        cmdId,
        action,
        payload
      });
    }

    res.json({ ok: true, id: cmdObj.id });
  });

  app.get('/api/remote/poll', (req, res) => {
    const room = normalizeRoom(typeof req.query.room === 'string' ? req.query.room : '');
    if (!room) return res.status(400).json({ error: 'room inválido' });
    const role = req.query.role === 'host' ? 'host' : 'controller';
    const clientId = typeof req.query.clientId === 'string' ? req.query.clientId.slice(0, 80) : '';
    const since = Number(req.query.since || 0);

    if (clientId) updateSession(room, clientId, role);

    let commands: any[] = [];
    if (role === 'host' && roomCommands.has(room)) {
      // TTL de 20s: comando antigo não executa quando o host volta depois
      const cutoff = Date.now() - 20_000;
      commands = roomCommands.get(room)!.filter(c => c.id > since && c.timestamp >= cutoff);
    }

    res.json({
      room,
      hasHost: getRoomHasHost(room),
      controllersCount: getRoomControllersCount(room),
      state: roomStates.get(room)?.state || null,
      commands
    });
  });

  // API Health Check
  app.get('/api/health', (_req, res) => {
    res.json({ status: 'ok' });
  });

  // Server-side Gemini API Route
  app.post('/api/ai', async (req, res) => {
    const ip = req.ip || req.socket?.remoteAddress || 'unknown';
    if (rateLimited(`ai:${ip}`, 20, 60_000)) {
      return res.status(429).json({ error: 'Muitas requisições de IA. Aguarde um minuto.' });
    }
    try {
      const { type, content, promptText } = req.body ?? {};
      if ((typeof content === 'string' && content.length > 60_000) ||
          (typeof promptText === 'string' && promptText.length > 2_000)) {
        return res.status(413).json({ error: 'Texto muito longo para processar com IA.' });
      }
      const ai = getGenAI();
      let prompt = '';

      if (type === 'improve') {
        prompt = `Aja como um redator profissional de TV. Melhore o texto deste roteiro de teleprompter para garantir uma fluidez perfeita de fala, corrigindo erros e melhorando o ritmo.
Importante: Conserve quaisquer marcadores especiais presentes, como [PAUSA], [CUE: ...], [NOTA: ...], [ÊNFASE: ...], [BLOCO: ...].
Roteiro original:
${content || ''}`;
      } else if (type === 'summarize') {
        prompt = `Resuma este roteiro de teleprompter para deixá-lo mais dinâmico e rápido de ler.
Corte redundâncias, mas mantenha o sentido original e marcadores como [PAUSA].
Roteiro original:
${content || ''}`;
      } else if (type === 'generate') {
        prompt = `Crie um roteiro rápido para teleprompter sobre o seguinte tópico: "${promptText || ''}".
Inclua, de forma inteligente, alguns marcadores de formatação como [PAUSA] para indicar respiros, [ÊNFASE: palavra] para destaques, e [CUE: câmera/ação] se necessário.
Retorne apenas o texto do roteiro pronto.`;
      } else if (type === 'split_intervals' || type === 'dynamic_split') {
        prompt = `Você é um diretor de teleprompter e especialista em oratória e ritmo de locução de TV e vídeo.
Sua missão: Analisar o roteiro de teleprompter e aplicar quebra automática de linhas e separador de intervalos/pausas para tornar a leitura dinâmica, confortável e fluida para o orador.

CRÍTICO - REGRA DE OURO INVIOLÁVEL:
NÃO ALTERE, NÃO SUBSTITUA, NÃO CORRIJA, NÃO RESUMA E NÃO ADICIONE NENHUMA PALAVRA AO TEXTO.
Todas as palavras do texto original devem ser mantidas exatamente na mesma ordem e com o mesmo vocabulário. O conteúdo textual NÃO pode ser modificado.

O QUE VOCÊ DEVE FAZER EXCLUSIVAMENTE:
1. QUEBRA AUTOMÁTICA DE LINHAS (RITMO DE FALA):
   - Divida o texto em linhas curtas e dinâmicas (em média 3 a 7 palavras por linha), ideais para rolagem de teleprompter.
   - Faça a quebra nos pontos naturais de respiração da oratória (após vírgulas, pontos finais, conjunções, pausas dramáticas ou transições de pensamento).
   - Elimine parágrafos densos e blocos longos de texto contínuo.

2. INTERVALOS E PAUSAS [PAUSA]:
   - Insira o marcador [PAUSA] em linhas isoladas onde o apresentador deve fazer uma pausa natural para respirar, digerir a ideia, após perguntas retóricas para reflexão do espectador ou em mudanças de raciocínio.
   - Distribua as pausas de forma cadenciada e natural (a cada 2 a 4 frases ou após momentos de impacto).

3. MARCADORES DE ÊNFASE [ÊNFASE: palavra]:
   - Destaque palavras-chave de impacto envolvendo-as em [ÊNFASE: palavra] (utilize exatamente a palavra original do texto).

4. DIVISORES DE BLOCO [BLOCO: Título]:
   - Se o roteiro possuir mudanças claras de assunto ou atos (ex: Introdução, Desenvolvimento, Conclusão), insira [BLOCO: Nome do Bloco] no início do bloco.

5. PRESERVAR MARCADORES EXISTENTES:
   - Mantenha quaisquer marcadores já existentes no texto ([PAUSA], [CUE: ...], [NOTA: ...], [ÊNFASE: ...], [BLOCO: ...]).

Retorne EXCLUSIVAMENTE o texto resultante formatado e pronto para o teleprompter, sem introduções, aspas, preâmbulos ou notas explicativas.

Roteiro original:
${content || ''}`;
      } else {
        return res.status(400).json({ error: 'Tipo de ação inválido' });
      }

      const response = await ai.models.generateContent({
        model: 'gemini-3.8-flash',
        contents: prompt,
      });

      return res.json({ text: response.text || '' });
    } catch (err: any) {
      console.error('API /api/ai error:', err);
      const isMissingKey = err?.message?.includes('GEMINI_API_KEY');
      return res.status(isMissingKey ? 503 : 500).json({
        error: isMissingKey ? 'GEMINI_API_KEY não configurada no servidor.' : 'Erro ao processar com a IA. Tente novamente.'
      });
    }
  });

  app.use('/api', (_req, res) => {
    res.status(404).json({ error: 'Rota não encontrada' });
  });

  // Vite middleware for development or static serving for production
  if (process.env.NODE_ENV !== 'production') {
    const isHmrDisabled = process.env.DISABLE_HMR === 'true';
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        hmr: isHmrDisabled ? false : { server },
      },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), 'dist');
    app.use(express.static(distPath));
    app.get('*all', (_req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  server.listen(PORT, '0.0.0.0', () => {
    console.log(`Teleprompter server running on http://0.0.0.0:${PORT}`);
  });
}

startServer();
