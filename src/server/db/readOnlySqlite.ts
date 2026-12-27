import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SqliteStoreV7 } from './sqliteStoreV7.ts';

export interface ReadOnlyDbHandle {
  store: SqliteStoreV7;
  mode: 'readOnly' | 'immutable' | 'tempSnapshot';
  cleanup: () => void;
}

/**
 * Opens a live SQLite WAL database strictly read-only without ever writing to the live directory
 * (prevents host CLI scripts running as root from poisoning container UID 1000 `-wal`/`-shm` ownership):
 * 1. Direct `{ readOnly: true }` (zero-copy; reads live WAL frames when `-shm` exists or reader can map it).
 * 2. If SQLite cannot create `-shm` on a read-only mount/dir:
 *    - When `-wal` is absent or empty, opens with URI `?mode=ro&immutable=1`.
 *    - When `-wal` is non-empty, copies `db`, `-wal`, `-shm` into an isolated temp dir so live WAL frames
 *      are read accurately without mutating the live directory.
 */
export function openSqliteDbReadOnly(dbPath: string): ReadOnlyDbHandle {
  const absPath = path.resolve(dbPath);
  try {
    const store = new SqliteStoreV7(absPath, { readOnly: true });
    // Probe a lightweight read to confirm WAL/SHM access succeeds
    store.db.prepare('SELECT 1').get();
    return {
      store,
      mode: 'readOnly',
      cleanup: () => store.close(),
    };
  } catch {
    const walPath = `${absPath}-wal`;
    const shmPath = `${absPath}-shm`;
    const hasNonEmptyWal = fs.existsSync(walPath) && fs.statSync(walPath).size > 0;

    if (!hasNonEmptyWal) {
      const uri = `file:${encodeURI(absPath)}?mode=ro&immutable=1`;
      const store = new SqliteStoreV7(uri, { readOnly: true });
      return {
        store,
        mode: 'immutable',
        cleanup: () => store.close(),
      };
    }

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apex-sqlite-ro-'));
    const tmpDb = path.join(tmpDir, path.basename(absPath));
    try {
      fs.copyFileSync(absPath, tmpDb);
      if (fs.existsSync(walPath)) fs.copyFileSync(walPath, `${tmpDb}-wal`);
      if (fs.existsSync(shmPath)) fs.copyFileSync(shmPath, `${tmpDb}-shm`);
      const store = new SqliteStoreV7(tmpDb, { readOnly: true });
      return {
        store,
        mode: 'tempSnapshot',
        cleanup: () => {
          try {
            store.close();
          } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
          }
        },
      };
    } catch (err) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
      throw err;
    }
  }
}
