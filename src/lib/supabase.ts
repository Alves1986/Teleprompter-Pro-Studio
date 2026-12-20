import { createClient } from '@supabase/supabase-js';
import { SavedScript } from '../types';

const supabaseUrl = import.meta.env.VITE_SUPABASE_URL;
const supabaseAnonKey = import.meta.env.VITE_SUPABASE_ANON_KEY;

// URLs no Supabase seguem o padrão https://xyz.supabase.co
const isValidUrl = supabaseUrl && supabaseUrl.startsWith('https://');

// Inicialização segura
export const supabase = createClient(
  isValidUrl ? supabaseUrl : 'https://abcdefghijklm.supabase.co', 
  supabaseAnonKey || 'dummy-key'
);

export const isConfigured = !!(isValidUrl && supabaseAnonKey);

// Log para depuração interna (visível se o usuário abrir o console)
if (!isConfigured) {
  console.warn('Teleprompter Pro: Supabase não está configurado. Por favor, adicione VITE_SUPABASE_URL e VITE_SUPABASE_ANON_KEY no menu de Secrets.');
}

const SCRIPTS_KEY = 'tp_scripts_local';

// Lê a biblioteca sem destruir nada: JSON corrompido retorna null e quem
// chama NÃO escreve por cima (antes, upsert/delete tratavam como [] e
// apagavam a biblioteca inteira).
const readStoredScripts = (): any[] | null => {
  try {
    const saved = localStorage.getItem(SCRIPTS_KEY);
    if (!saved) return [];
    const parsed = JSON.parse(saved);
    return Array.isArray(parsed) ? parsed : null;
  } catch (err) {
    console.error('Erro ao ler scripts do localStorage:', err);
    return null;
  }
};

const writeStoredScripts = (scripts: any[]) => {
  try {
    localStorage.setItem(SCRIPTS_KEY, JSON.stringify(scripts));
  } catch (err) {
    // Quota cheia / storage bloqueado: avisa quem chamou em vez de fingir que salvou
    throw new Error('Não foi possível salvar no aparelho (armazenamento cheio ou bloqueado).');
  }
};

const coerceScript = (s: any): SavedScript | null => {
  if (!s || typeof s !== 'object') return null;
  return {
    ...s,
    id: String(s.id || 'script-' + Date.now() + '-' + Math.random().toString(36).substring(2, 7)),
    title: typeof s.title === 'string' ? s.title : 'Sem Título',
    content: typeof s.content === 'string' ? s.content : '',
    lastModified: typeof s.lastModified === 'number' ? s.lastModified : Date.now()
  };
};

export const scriptsApi = {
  async getAll(): Promise<SavedScript[]> {
    const parsed = readStoredScripts();
    if (!parsed) return [];

    // Deduplica só por ID (cópia intencional com mesmo título/conteúdo é
    // roteiro legítimo e não some mais ao abrir a biblioteca).
    const seenIds = new Set<string>();
    const deduped: SavedScript[] = [];
    const sorted = [...parsed].sort((a, b) => (b?.lastModified || 0) - (a?.lastModified || 0));
    for (const raw of sorted) {
      const script = coerceScript(raw);
      if (!script || seenIds.has(script.id)) continue;
      seenIds.add(script.id);
      deduped.push(script);
    }

    if (deduped.length !== parsed.length) {
      try { writeStoredScripts(deduped); } catch { /* leitura não falha por escrita */ }
    }
    return deduped;
  },

  async upsert(script: any): Promise<SavedScript> {
    const scripts = readStoredScripts();
    if (!scripts) {
      throw new Error('Biblioteca local ilegível; nada foi sobrescrito.');
    }

    const targetId: string = script.id && script.id !== 'temp'
      ? String(script.id)
      : 'script-' + Date.now() + '-' + Math.random().toString(36).substring(2, 7);

    const newScriptObj: SavedScript = {
      ...script,
      id: targetId,
      title: typeof script.title === 'string' ? script.title : 'Sem Título',
      content: typeof script.content === 'string' ? script.content : '',
      lastModified: Date.now()
    };

    const index = scripts.findIndex(s => s && String(s.id) === targetId);
    if (index >= 0) {
      scripts[index] = newScriptObj;
    } else {
      scripts.unshift(newScriptObj);
    }

    writeStoredScripts(scripts);
    return newScriptObj;
  },

  async delete(id: string) {
    const scripts = readStoredScripts();
    if (!scripts) {
      throw new Error('Biblioteca local ilegível; nada foi apagado.');
    }
    const remaining = scripts.filter(s => s && String(s.id) !== String(id));
    writeStoredScripts(remaining);
  },

  async purgeDuplicates() {
    return this.getAll();
  }
};
