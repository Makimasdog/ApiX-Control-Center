import { homedir } from 'node:os';
import { Worker } from 'node:worker_threads';

const names = {
  codex: 'Codex CLI', claude: 'Claude Code', pi: 'Pi CLI', omp: 'OMP', opencode: 'OpenCode',
  amp: 'Amp', antigravity: 'Antigravity CLI', gemini: 'Gemini CLI', kimi: 'Kimi Code',
  trae: 'Trae', qoder: 'Qoder', workbuddy: 'WorkBuddy',
};
export type Provider = {
  id: keyof typeof names;
  name: string;
  status: 'ok' | 'empty' | 'partial' | 'unsupported' | 'error';
  input: number | null;
  output: number | null;
  cached: number | null;
  total: number | null;
  requests: number | null;
  updatedAt: string | null;
  windows: { label: string; usedPercent: number; resetAt: string | null; observedAt: string }[];
  note: string;
};
type Days = 1 | 7 | 30;
type Report = { asOf: string; days: Days; providers: Provider[] };

function scan(days: Days, home: string): Promise<Report> {
  const now = new Date();
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate() - days + 1).getTime();
  const providers = (Object.keys(names) as Provider['id'][]).map((id): Provider => {
    const supported = ['codex', 'claude', 'pi', 'omp', 'opencode'].includes(id);
    return { id, name: names[id], status: supported ? 'error' : 'unsupported', input: null, output: null,
      cached: null, total: null, requests: null, updatedAt: null, windows: [],
      note: supported ? '本机扫描失败或超时。' : '暂无支持的本机用量来源。' };
  });
  const report = { asOf: now.toISOString(), days, providers };
  return new Promise(resolve => {
    let worker: Worker;
    try {
      worker = new Worker(new URL('./external-usage-worker.js', import.meta.url), {
        workerData: { home, now: now.getTime(), start }, resourceLimits: { maxOldGenerationSizeMb: 128 },
      });
    } catch {
      resolve(report);
      return;
    }
    const timer = setTimeout(() => {
      void worker.terminate();
      resolve(report);
    }, 10_000);
    worker.on('message', (row: Provider) => {
      const target = providers.find(p => p.id === row.id);
      if (target) Object.assign(target, row);
    });
    worker.once('error', () => { /* Unfinished providers retain the generic error. */ });
    worker.once('exit', () => {
      clearTimeout(timer);
      resolve(report);
    });
  });
}

const cache = new Map<Days, Report>();
const pending = new Map<Days, Promise<Report>>();
let queue = Promise.resolve();
let scope = '';

export async function readExternalUsage(days: Days, refresh: boolean): Promise<Report> {
  if (![1, 7, 30].includes(days) || typeof refresh !== 'boolean') throw new TypeError('Invalid usage options');
  const home = homedir();
  const key = `${home}\0${new Date().toDateString()}`;
  if (key !== scope) {
    cache.clear();
    pending.clear();
    scope = key;
  }
  let job = pending.get(days);
  if (!job) {
    const cached = cache.get(days);
    const age = cached && Date.now() - Date.parse(cached.asOf);
    if (!refresh && cached && age !== undefined && age >= 0 && age < 60_000 &&
        !cached.providers.some(p => p.windows.some(w => w.resetAt && Date.parse(w.resetAt) <= Date.now()))) {
      return structuredClone(cached);
    }
    job = queue.then(() => scan(days, home));
    pending.set(days, job);
    queue = job.then(report => {
      if (pending.get(days) === job) {
        cache.set(days, report);
        pending.delete(days);
      }
    }, () => { if (pending.get(days) === job) pending.delete(days); });
  }
  return structuredClone(await job);
}
