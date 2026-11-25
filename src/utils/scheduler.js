import cron from 'node-cron';
import { readFile, writeFile } from 'fs/promises';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));

function getStatePath() {
  const basePath = process.env.DATA_DIR || join(__dirname, '../../');
  return join(basePath, '.scheduler-state.json');
}

let job = null;

/**
 * Loads the persisted auto-sync enabled state, falling back to AUTO_SYNC_ENABLED (default true).
 * @returns {Promise<boolean>}
 */
export async function loadSchedulerEnabled() {
  try {
    const raw = await readFile(getStatePath(), 'utf-8');
    const parsed = JSON.parse(raw);
    if (typeof parsed?.enabled === 'boolean') {
      return parsed.enabled;
    }
  } catch {
    // Missing or unreadable state file falls back to env default
  }
  return process.env.AUTO_SYNC_ENABLED !== 'false';
}

/**
 * Persists the auto-sync enabled state to disk.
 * @param {boolean} enabled
 */
export async function saveSchedulerEnabled(enabled) {
  await writeFile(getStatePath(), JSON.stringify({ enabled: Boolean(enabled) }, null, 2), 'utf-8');
}

// runFn must handle its own concurrency guard before doing any work.
export function start(runFn) {
  if (job) return;
  job = cron.schedule('*/15 * * * *', () => {
    runFn().catch((err) => {
      console.error('[CRON] Onverwachte fout:', err?.message || err);
    });
  });
}

export function stop() {
  if (!job) return;
  job.stop();
  job = null;
}

export function isActive() {
  return job !== null;
}
