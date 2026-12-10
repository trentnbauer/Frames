import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';
import { isSealed, keyFor, seal, unseal } from './crypt.js';

export type DB = Database.Database;

/** Remove only shoots with no photo records, including their polymorphic share links. */
export function pruneEmptyShoots(db: DB, id?: number): number {
  const hasUnsorted = (db.prepare('PRAGMA table_info(shoots)').all() as { name: string }[]).some((c) => c.name === 'unsorted'); // an older database gets the column from a later migration
  const empty = `SELECT s.id FROM shoots s WHERE ${hasUnsorted ? 's.unsorted = 0 AND ' : ''}NOT EXISTS (SELECT 1 FROM photos p WHERE p.shoot_id = s.id)${id === undefined ? '' : ' AND s.id = ?'}`;
  const args = id === undefined ? [] : [id];
  return db.transaction(() => {
    db.prepare(`DELETE FROM shares WHERE kind = 'shoot' AND target_id IN (${empty})`).run(...args);
    return db.prepare(`DELETE FROM shoots WHERE id IN (${empty})`).run(...args).changes;
  })();
}

// Version 1: the original schema. Existing databases already have it.
const SCHEMA = `
CREATE TABLE IF NOT EXISTS shoots (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT '',
  place TEXT NOT NULL DEFAULT '',
  imported_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS photos (
  id INTEGER PRIMARY KEY,
  shoot_id INTEGER NOT NULL REFERENCES shoots(id),
  path TEXT NOT NULL UNIQUE,
  file TEXT NOT NULL,
  hash TEXT NOT NULL,
  title TEXT NOT NULL,
  w INTEGER NOT NULL DEFAULT 0,
  h INTEGER NOT NULL DEFAULT 0,
  captured_at TEXT,
  camera TEXT NOT NULL DEFAULT '',
  lens TEXT NOT NULL DEFAULT '',
  exposure TEXT NOT NULL DEFAULT '',
  file_type TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  has_derivs INTEGER NOT NULL DEFAULT 0,
  added_at TEXT NOT NULL,
  next_review_at TEXT,
  archived INTEGER NOT NULL DEFAULT 0,
  missing INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS photos_hash ON photos(hash);
CREATE INDEX IF NOT EXISTS photos_shoot ON photos(shoot_id);
CREATE TABLE IF NOT EXISTS tags (
  photo_id INTEGER NOT NULL REFERENCES photos(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT 'user',
  accepted INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY (photo_id, name)
);
CREATE TABLE IF NOT EXISTS reviews (
  id INTEGER PRIMARY KEY,
  photo_id INTEGER NOT NULL REFERENCES photos(id) ON DELETE CASCADE,
  session INTEGER NOT NULL,
  run_id TEXT,
  date TEXT NOT NULL,
  rating INTEGER NOT NULL CHECK (rating BETWEEN 1 AND 5),
  note TEXT
);
CREATE INDEX IF NOT EXISTS reviews_photo ON reviews(photo_id);
CREATE TABLE IF NOT EXISTS collections (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  target TEXT
);
CREATE TABLE IF NOT EXISTS collection_photos (
  collection_id INTEGER NOT NULL REFERENCES collections(id) ON DELETE CASCADE,
  photo_id INTEGER NOT NULL REFERENCES photos(id) ON DELETE CASCADE,
  pos INTEGER NOT NULL,
  chosen INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (collection_id, photo_id)
);
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS dismissed (kind TEXT NOT NULL, photo_id INTEGER NOT NULL, PRIMARY KEY (kind, photo_id));
CREATE TABLE IF NOT EXISTS duplicates (path TEXT PRIMARY KEY, hash TEXT NOT NULL);
`;

const hasColumn = (db: DB, table: string, col: string) => (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).some((c) => c.name === col);
const addColumn = (db: DB, table: string, col: string, ddl: string) => { if (!hasColumn(db, table, col)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${ddl}`); };

/** Days in each interval label (the same as schedule.ts, which cannot be imported here: it would be circular through settings). */
const INTERVAL_DAYS: Record<string, number> = { '1 day': 1, '1 week': 7, '1 month': 30, '3 months': 90, '6 months': 182, '1 year': 365 };

/**
 * Is a tag from the AI a list run together rather than a name? Three or more words are a list ("white car sunset"), unless a joining
 * word makes them one name ("black and white", "rule of thirds"). One or two words ("golden hour", "white car") are always a name.
 */
export function runTogether(name: string): boolean {
  const w = name.trim().split(/\s+/);
  return w.length >= 4 || (w.length === 3 && !/^(and|of|in|on|at|with|by|&)$/i.test(w[1]));
}

/** Each step runs once, in order, and is safe to re-run. The database version is stored in PRAGMA user_version. */
export const MIGRATIONS: ((db: DB) => void)[] = [
  // 2: location, analysis, variants, metadata, AI, richer organisation
  (db) => {
    for (const [c, d] of [
      ['description', "TEXT NOT NULL DEFAULT ''"], ['desc_source', "TEXT NOT NULL DEFAULT ''"], ['title_user', 'INTEGER NOT NULL DEFAULT 0'],
      ['lat', 'REAL'], ['lon', 'REAL'], ['place', "TEXT NOT NULL DEFAULT ''"],
      ['dhash', 'TEXT'], ['palette', 'TEXT'], ['colors', "TEXT NOT NULL DEFAULT ''"],
      ['brightness', 'REAL'], ['contrast', 'REAL'], ['saturation', 'REAL'],
      ['parent_id', 'INTEGER'], ['mtime', 'INTEGER'],
      ['ai_status', 'TEXT'], ['ai_json', 'TEXT'], ['ai_attempts', 'INTEGER NOT NULL DEFAULT 0'], ['embedding', 'BLOB'],
      ['xmp_rating', 'INTEGER'], ['xmp_sig', 'TEXT'],
    ] as const) addColumn(db, 'photos', c, d);
    addColumn(db, 'shoots', 'description', "TEXT NOT NULL DEFAULT ''");
    addColumn(db, 'shoots', 'date_from', 'TEXT');
    addColumn(db, 'shoots', 'date_to', 'TEXT');
    addColumn(db, 'collections', 'theme', "TEXT NOT NULL DEFAULT ''");
    addColumn(db, 'tags', 'kind', "TEXT NOT NULL DEFAULT 'tag'");
    db.exec(`
      CREATE TABLE IF NOT EXISTS vocab (name TEXT NOT NULL, kind TEXT NOT NULL, PRIMARY KEY (name, kind));
      CREATE TABLE IF NOT EXISTS feedback (id INTEGER PRIMARY KEY, kind TEXT NOT NULL, photo_id INTEGER NOT NULL, verdict TEXT NOT NULL, ts TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS dup_ignored (a INTEGER NOT NULL, b INTEGER NOT NULL, PRIMARY KEY (a, b));
      CREATE TABLE IF NOT EXISTS xmp_conflicts (photo_id INTEGER NOT NULL, field TEXT NOT NULL, mine TEXT NOT NULL, theirs TEXT NOT NULL, PRIMARY KEY (photo_id, field));
      CREATE INDEX IF NOT EXISTS photos_captured ON photos(captured_at);
      CREATE INDEX IF NOT EXISTS photos_parent ON photos(parent_id);
      CREATE INDEX IF NOT EXISTS photos_next_review ON photos(next_review_at);
      CREATE INDEX IF NOT EXISTS photos_ai ON photos(ai_status);
      CREATE INDEX IF NOT EXISTS tags_name ON tags(name);
      CREATE INDEX IF NOT EXISTS reviews_date ON reviews(date);
      CREATE INDEX IF NOT EXISTS colpho_photo ON collection_photos(photo_id);
    `);
  },
  // 3: share links
  (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS shares (
        id INTEGER PRIMARY KEY, token TEXT NOT NULL UNIQUE, kind TEXT NOT NULL, target_id INTEGER NOT NULL,
        label TEXT NOT NULL DEFAULT '', allow_download INTEGER NOT NULL DEFAULT 0, allow_review INTEGER NOT NULL DEFAULT 0,
        expires_at TEXT, created_at TEXT NOT NULL, revoked INTEGER NOT NULL DEFAULT 0, views INTEGER NOT NULL DEFAULT 0, downloads INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS share_reviews (
        id INTEGER PRIMARY KEY, share_id INTEGER NOT NULL REFERENCES shares(id) ON DELETE CASCADE,
        photo_id INTEGER NOT NULL REFERENCES photos(id) ON DELETE CASCADE, reviewer TEXT NOT NULL DEFAULT '',
        rating INTEGER NOT NULL CHECK (rating BETWEEN 1 AND 5), note TEXT, ts TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS share_reviews_share ON share_reviews(share_id);
    `);
  },
  // 4: sign-in sessions (only a hash of each session token is stored)
  (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY, provider TEXT NOT NULL, sub TEXT NOT NULL, email TEXT NOT NULL DEFAULT '', name TEXT NOT NULL DEFAULT '',
        created TEXT NOT NULL, expires TEXT NOT NULL, last_seen TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS sessions_expires ON sessions(expires);
    `);
  },
  // 5: what has been copied from each cloud connection (so a file is fetched once and never overwritten)
  (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS cloud_files (
        conn_id TEXT NOT NULL, remote_id TEXT NOT NULL, rel TEXT NOT NULL, version TEXT NOT NULL DEFAULT '', size INTEGER NOT NULL DEFAULT 0, synced TEXT NOT NULL,
        PRIMARY KEY (conn_id, remote_id)
      );
      CREATE INDEX IF NOT EXISTS cloud_files_rel ON cloud_files(conn_id, rel);
    `);
  },
  // 6: several AI sources instead of one. The single old configuration becomes the first source and stays active.
  (db) => {
    const row = db.prepare("SELECT value FROM settings WHERE key = 'settings'").get() as { value: string } | undefined;
    if (!row) return;
    const st = JSON.parse(row.value) as Record<string, any>;
    if (st.ai !== undefined && st.ai !== 'off' || st.aiEndpoint) {
      const local = st.ai === 'local';
      const id = 'first';
      const src = { id, type: local ? 'ollama' : 'custom', name: local ? 'Ollama' : 'My AI service', endpoint: st.aiEndpoint ?? '', model: st.aiModel ?? '', embedModel: st.aiEmbedModel ?? '', ack: !!st.aiExternalAck };
      db.prepare('INSERT OR IGNORE INTO settings(key, value) VALUES(?, ?)').run('aiSources', JSON.stringify([src]));
      const key = db.prepare("SELECT value FROM settings WHERE key = 'secret:aiKey'").get() as { value: string } | undefined;
      if (key) db.prepare('INSERT OR IGNORE INTO settings(key, value) VALUES(?, ?)').run(`secret:ai:${id}:key`, key.value);
      if (st.ai !== 'off') st.aiActive = id;
    }
    for (const k of ['ai', 'aiEndpoint', 'aiModel', 'aiEmbedModel', 'aiExternalAck']) delete st[k];
    db.prepare("UPDATE settings SET value = ? WHERE key = 'settings'").run(JSON.stringify(st));
    db.prepare("DELETE FROM settings WHERE key = 'secret:aiKey'").run();
  },
  // 7: a photograph that has never been reviewed is counted as reviewed when it was added, and first comes up one interval later (not straight away).
  (db) => {
    const saved = getSetting<{ intervals?: string[] }>(db, 'settings', {});
    const days = INTERVAL_DAYS[saved.intervals?.[0] ?? '1 week'] ?? 7;
    db.prepare("UPDATE photos SET next_review_at = strftime('%Y-%m-%dT%H:%M:%fZ', added_at, ?) WHERE next_review_at = added_at AND NOT EXISTS (SELECT 1 FROM reviews r WHERE r.photo_id = photos.id)").run(`+${days} days`);
  },
  // 8: photographs taken out of Frames are remembered by their fingerprint, so a scan of the library does not import them again.
  (db) => {
    db.exec('CREATE TABLE IF NOT EXISTS removed (hash TEXT PRIMARY KEY, path TEXT NOT NULL, file TEXT NOT NULL, removed_at TEXT NOT NULL)');
  },
  // 9: a cloud photograph kept as a smaller copy remembers its original in the cloud (its name and size there), to fetch it again for an export.
  (db) => {
    addColumn(db, 'cloud_files', 'shrunk', 'INTEGER NOT NULL DEFAULT 0');
    addColumn(db, 'cloud_files', 'orig_size', 'INTEGER NOT NULL DEFAULT 0');
    addColumn(db, 'cloud_files', 'orig_w', 'INTEGER NOT NULL DEFAULT 0');
    addColumn(db, 'cloud_files', 'orig_h', 'INTEGER NOT NULL DEFAULT 0');
    addColumn(db, 'cloud_files', 'remote_name', "TEXT NOT NULL DEFAULT ''");
  },
  // 10: a composition can be marked printed (done and archived), with the day it was.
  (db) => {
    addColumn(db, 'collections', 'printed_at', 'TEXT');
  },
  // 11: a guest of a composition's share link can suggest another candidate in place of one of the chosen prints.
  (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS share_suggestions (
        id INTEGER PRIMARY KEY, share_id INTEGER NOT NULL REFERENCES shares(id) ON DELETE CASCADE,
        reviewer TEXT NOT NULL DEFAULT '', for_id INTEGER NOT NULL REFERENCES photos(id) ON DELETE CASCADE,
        photo_id INTEGER NOT NULL REFERENCES photos(id) ON DELETE CASCADE, note TEXT, ts TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS share_suggestions_share ON share_suggestions(share_id);
    `);
  },
  // 12: a photoshoot can carry subjects and tags that apply to every photograph in it (alongside its place).
  (db) => {
    addColumn(db, 'shoots', 'shared', "TEXT NOT NULL DEFAULT '{}'");
  },
  // 13: a guest of a share link can leave a comment, on the whole link or on one photograph. Only the photographer sees them.
  (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS share_comments (
        id INTEGER PRIMARY KEY, share_id INTEGER NOT NULL REFERENCES shares(id) ON DELETE CASCADE,
        reviewer TEXT NOT NULL DEFAULT '', photo_id INTEGER REFERENCES photos(id) ON DELETE CASCADE, body TEXT NOT NULL, ts TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS share_comments_share ON share_comments(share_id);
    `);
  },
  // 14: a composition's layout: the prints on the wall, each with its own size, orientation, frame and place (null: derived from the older target).
  (db) => {
    addColumn(db, 'collections', 'layout', 'TEXT');
  },
  // 15: a guest of a share link can suggest a different layout (sizes, frames, more or fewer prints). Kept apart from the composition until the photographer applies it.
  (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS share_layouts (
        id INTEGER PRIMARY KEY, share_id INTEGER NOT NULL REFERENCES shares(id) ON DELETE CASCADE,
        reviewer TEXT NOT NULL DEFAULT '', layout TEXT NOT NULL, note TEXT, ts TEXT NOT NULL,
        UNIQUE (share_id, reviewer)
      );
    `);
  },
  // 16: a guest of a share link can suggest another colour for a print's frame.
  (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS share_frames (
        id INTEGER PRIMARY KEY, share_id INTEGER NOT NULL REFERENCES shares(id) ON DELETE CASCADE,
        reviewer TEXT NOT NULL DEFAULT '', print_id INTEGER NOT NULL, color TEXT NOT NULL, ts TEXT NOT NULL,
        UNIQUE (share_id, reviewer, print_id)
      );
    `);
  },
  // 17: tags the AI ran together into one ("dog sign signpost forest nature") become one tag each. Only AI suggestions of four or more words are touched.
  (db) => {
    const rows = db.prepare("SELECT photo_id, name, accepted, kind FROM tags WHERE source = 'ai' AND (LENGTH(name) - LENGTH(REPLACE(name, ' ', ''))) >= 3").all() as { photo_id: number; name: string; accepted: number; kind: string }[];
    for (const r of rows) {
      db.prepare('DELETE FROM tags WHERE photo_id = ? AND name = ?').run(r.photo_id, r.name);
      for (const w of new Set(r.name.split(/\s+/).filter((x) => x && x.length <= 40))) db.prepare("INSERT OR IGNORE INTO tags(photo_id, name, source, accepted, kind) VALUES(?, ?, 'ai', ?, ?)").run(r.photo_id, w, r.accepted, r.kind);
    }
  },
  // 18: which metadata fields a person has set by hand (comma separated: latlon, camera, ...), so reading the file again never overwrites them.
  (db) => {
    addColumn(db, 'photos', 'user_fields', "TEXT NOT NULL DEFAULT ''");
  },
  // 19: camera settings as numbers (so they can be edited and searched), and whether a photograph is film or digital and which film stock.
  (db) => {
    addColumn(db, 'photos', 'iso', 'INTEGER');
    addColumn(db, 'photos', 'aperture', 'REAL');
    addColumn(db, 'photos', 'shutter', "TEXT NOT NULL DEFAULT ''");
    addColumn(db, 'photos', 'focal_mm', 'REAL');
    addColumn(db, 'photos', 'medium', "TEXT NOT NULL DEFAULT ''");
    addColumn(db, 'photos', 'film', "TEXT NOT NULL DEFAULT ''");
    // Filled from the exposure text each photograph already has ("1/250s · f/2.8 · ISO 800").
    for (const r of db.prepare("SELECT id, exposure FROM photos WHERE exposure <> ''").all() as { id: number; exposure: string }[]) {
      const sh = /(1\/\d+)s/.exec(r.exposure)?.[1] ?? '', ap = /f\/([\d.]+)/.exec(r.exposure)?.[1], iso = /ISO (\d+)/.exec(r.exposure)?.[1];
      db.prepare('UPDATE photos SET shutter = ?, aperture = ?, iso = ? WHERE id = ?').run(sh, ap ? Number(ap) : null, iso ? Number(iso) : null, r.id);
    }
  },
  // 20: default camera details: which of a photograph's camera, lens, film or digital and film stock came from a default (a photoshoot's or the person's own), and a photoshoot's own defaults.
  (db) => {
    addColumn(db, 'photos', 'gear_src', "TEXT NOT NULL DEFAULT ''");
    addColumn(db, 'shoots', 'gear', "TEXT NOT NULL DEFAULT ''");
  },
  // 21: camera details as tags: the focal length as a 35mm camera would give it (for wide angle, regular or telephoto), and the tags last made from the details, so a tag a person removed is not put back.
  (db) => {
    addColumn(db, 'photos', 'focal35', 'REAL');
    addColumn(db, 'photos', 'gear_sig', "TEXT NOT NULL DEFAULT ''");
  },
  // share links: PIN lock, permissions and the guest-facing options of the redesigned Share dialog
  (db) => {
    addColumn(db, 'shares', 'pin', "TEXT NOT NULL DEFAULT ''");
    addColumn(db, 'shares', 'allow_suggest', 'INTEGER');
    addColumn(db, 'shares', 'see_each_other', 'INTEGER NOT NULL DEFAULT 0');
    addColumn(db, 'shares', 'show_guests', 'INTEGER NOT NULL DEFAULT 0');
    addColumn(db, 'shares', 'ask_name', 'INTEGER NOT NULL DEFAULT 1');
  },
  // collections remember when they were last changed, for "most recently edited"
  (db) => { addColumn(db, 'collections', 'updated_at', 'TEXT'); },
  // the portfolio: favourites, and photographs left out (which always wins over the automatic score rule)
  (db) => { db.exec('CREATE TABLE IF NOT EXISTS portfolio_marks (photo_id INTEGER PRIMARY KEY REFERENCES photos(id) ON DELETE CASCADE, favourite INTEGER NOT NULL DEFAULT 0, out INTEGER NOT NULL DEFAULT 0)'); },
  // gear and wishlist
  (db) => {
    db.exec(`CREATE TABLE IF NOT EXISTS gear_items (
      id INTEGER PRIMARY KEY, kind TEXT NOT NULL, name TEXT NOT NULL, type TEXT NOT NULL DEFAULT 'other', system TEXT NOT NULL DEFAULT '',
      year INTEGER, why TEXT NOT NULL DEFAULT '', link TEXT NOT NULL DEFAULT '', price REAL, rank INTEGER NOT NULL DEFAULT 0, bought_at TEXT, created_at TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS gear_items_kind ON gear_items(kind, rank)`);
  },
  // a date the person set by hand on a photograph (the camera date and the upload date stay as they were)
  (db) => { addColumn(db, 'photos', 'date_edit', 'TEXT'); },
  // who a share link was emailed to, and whether it arrived
  (db) => { db.exec('CREATE TABLE IF NOT EXISTS share_invites (id INTEGER PRIMARY KEY, share_id INTEGER NOT NULL REFERENCES shares(id) ON DELETE CASCADE, email TEXT NOT NULL, status TEXT NOT NULL, error TEXT NOT NULL DEFAULT \'\', at TEXT NOT NULL)'); },
  // share links: "Show guests: only the wall" (otherwise all candidates)
  (db) => { addColumn(db, 'shares', 'only_wall', 'INTEGER NOT NULL DEFAULT 0'); },
  // notifications (the bell): what happened, where it leads, and whether it has been read
  (db) => {
    db.exec(`CREATE TABLE IF NOT EXISTS notifications (
      id INTEGER PRIMARY KEY, kind TEXT NOT NULL, text TEXT NOT NULL, created_at TEXT NOT NULL, read INTEGER NOT NULL DEFAULT 0,
      screen TEXT NOT NULL DEFAULT '', anchor TEXT NOT NULL DEFAULT '', ref TEXT NOT NULL DEFAULT '');
      CREATE INDEX IF NOT EXISTS notifications_created ON notifications(created_at);`);
  },
  // where a photograph was taken, in full: the address and kind of place, and how much the public may see (exact, suburb or city)
  (db) => { addColumn(db, 'photos', 'place_address', "TEXT NOT NULL DEFAULT ''"); addColumn(db, 'photos', 'place_kind', "TEXT NOT NULL DEFAULT ''"); addColumn(db, 'photos', 'place_precision', "TEXT NOT NULL DEFAULT 'exact'"); },
  // the serial number of a piece of gear
  (db) => { addColumn(db, 'gear_items', 'serial', "TEXT NOT NULL DEFAULT ''"); },
  // which preview size and quality each photograph's preview was made with, so a change of standards can find the ones to convert
  (db) => { addColumn(db, 'photos', 'preview_spec', "TEXT NOT NULL DEFAULT ''"); },
  // the original pixel size of an uploaded photograph that was kept as a smaller copy, so print sizes use the original's
  (db) => { db.exec('CREATE TABLE IF NOT EXISTS shrunk_uploads (file TEXT PRIMARY KEY, orig_w INTEGER NOT NULL DEFAULT 0, orig_h INTEGER NOT NULL DEFAULT 0)'); },
  // Explicit composition lifecycle. Previously printed compositions remain complete and read-only.
  (db) => {
    addColumn(db, 'collections', 'stage', "TEXT NOT NULL DEFAULT 'progress' CHECK(stage IN ('progress', 'review', 'done'))");
    db.exec("UPDATE collections SET stage = 'done' WHERE printed_at IS NOT NULL");
  },
  // Clear the bell without losing event references used to suppress duplicate notifications.
  (db) => { addColumn(db, 'notifications', 'cleared_at', 'TEXT'); },
  // Remember discovered gear even after its notification is dismissed or pruned.
  (db) => { db.exec("CREATE TABLE IF NOT EXISTS gear_discoveries (id INTEGER PRIMARY KEY, type TEXT NOT NULL CHECK(type IN ('camera','lens')), name TEXT NOT NULL, key TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'new' CHECK(state IN ('new','added','blacklisted')), UNIQUE(type, key))"); },
  // Clean existing empty shoots and keep photo removals/moves atomic with shoot and share cleanup.
  (db) => {
    pruneEmptyShoots(db);
    db.exec(`
      CREATE TRIGGER IF NOT EXISTS prune_shoot_after_photo_delete AFTER DELETE ON photos
      WHEN NOT EXISTS (SELECT 1 FROM photos WHERE shoot_id = OLD.shoot_id)
      BEGIN
        DELETE FROM shares WHERE kind = 'shoot' AND target_id = OLD.shoot_id;
        DELETE FROM shoots WHERE id = OLD.shoot_id;
      END;
      CREATE TRIGGER IF NOT EXISTS prune_shoot_after_photo_move AFTER UPDATE OF shoot_id ON photos
      WHEN OLD.shoot_id != NEW.shoot_id AND NOT EXISTS (SELECT 1 FROM photos WHERE shoot_id = OLD.shoot_id)
      BEGIN
        DELETE FROM shares WHERE kind = 'shoot' AND target_id = OLD.shoot_id;
        DELETE FROM shoots WHERE id = OLD.shoot_id;
      END;
    `);
  },
  // Keep a manual removal decision until its personal rating history changes.
  (db) => { db.exec('CREATE TABLE IF NOT EXISTS removal_kept (photo_id INTEGER PRIMARY KEY REFERENCES photos(id) ON DELETE CASCADE, review_count INTEGER NOT NULL, rating_sum INTEGER NOT NULL)'); },
  (db) => {
    db.exec(`
    CREATE TABLE IF NOT EXISTS photo_recovery(id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT NOT NULL, file TEXT NOT NULL, removed_at TEXT NOT NULL, snapshot TEXT NOT NULL, thumb BLOB);
    CREATE TABLE IF NOT EXISTS change_journal(id INTEGER PRIMARY KEY AUTOINCREMENT, label TEXT NOT NULL, changes TEXT NOT NULL, created_at TEXT NOT NULL, undone_at TEXT);
    CREATE TABLE IF NOT EXISTS gear_aliases(id INTEGER PRIMARY KEY AUTOINCREMENT, gear_id INTEGER NOT NULL REFERENCES gear_items(id) ON DELETE CASCADE, type TEXT NOT NULL CHECK(type IN ('camera','lens')), name TEXT NOT NULL, key TEXT NOT NULL, UNIQUE(type,key));
  `);
    const fresh = !hasColumn(db, 'photos', 'raw_camera');
    addColumn(db, 'photos', 'raw_camera', "TEXT NOT NULL DEFAULT ''");
    addColumn(db, 'photos', 'raw_lens', "TEXT NOT NULL DEFAULT ''");
    if (fresh) db.exec('UPDATE photos SET raw_camera=camera,raw_lens=lens');
  },

  (db) => {
    db.exec(
      'CREATE TABLE IF NOT EXISTS saved_views(id INTEGER PRIMARY KEY AUTOINCREMENT,name TEXT NOT NULL COLLATE NOCASE UNIQUE,filters TEXT NOT NULL,created_at TEXT NOT NULL)',
    );
  },

  (db) => {
    db.exec(
      `CREATE TABLE IF NOT EXISTS wishlist_history(id INTEGER PRIMARY KEY AUTOINCREMENT,event TEXT NOT NULL,snapshot TEXT NOT NULL,owned_after TEXT,owned_id INTEGER,estimated REAL,paid REAL,currency TEXT NOT NULL,date TEXT NOT NULL,note TEXT NOT NULL DEFAULT '',restored_at TEXT);`,
    );
  },

  (db) => {
    db.exec(
      `CREATE TABLE IF NOT EXISTS import_runs(id TEXT PRIMARY KEY,source TEXT NOT NULL,status TEXT NOT NULL,started_at TEXT NOT NULL,finished_at TEXT);CREATE TABLE IF NOT EXISTS import_files(id INTEGER PRIMARY KEY AUTOINCREMENT,run_id TEXT NOT NULL REFERENCES import_runs(id) ON DELETE CASCADE,path TEXT NOT NULL,file TEXT NOT NULL,status TEXT NOT NULL,photo_id INTEGER REFERENCES photos(id) ON DELETE SET NULL,error TEXT NOT NULL DEFAULT '',UNIQUE(run_id,path));`,
    );
  },

  (db) => {
    db.exec(
      `CREATE TABLE IF NOT EXISTS collection_versions(id INTEGER PRIMARY KEY AUTOINCREMENT,collection_id INTEGER NOT NULL REFERENCES collections(id) ON DELETE CASCADE,name TEXT NOT NULL,snapshot TEXT NOT NULL,background BLOB,created_at TEXT NOT NULL,UNIQUE(collection_id,name));CREATE TABLE IF NOT EXISTS version_photos(version_id INTEGER NOT NULL REFERENCES collection_versions(id) ON DELETE CASCADE,photo_id INTEGER NOT NULL REFERENCES photos(id) ON DELETE CASCADE,PRIMARY KEY(version_id,photo_id));`,
    );
    addColumn(db, 'shares', 'version_id', 'INTEGER REFERENCES collection_versions(id) ON DELETE RESTRICT');
  },

  (db) => {
    db.exec(
      `CREATE TABLE IF NOT EXISTS metadata_jobs(id TEXT PRIMARY KEY,input TEXT NOT NULL,cursor INTEGER NOT NULL DEFAULT 0,operation_id INTEGER,status TEXT NOT NULL,created_at TEXT NOT NULL);`,
    );
  },
  // Track the provider only while an AI tag is waiting for approval.
  (db) => {
    addColumn(db, 'tags', 'ai_source_id', "TEXT NOT NULL DEFAULT ''");
  },
  // A vote to delete (the bin) is the lowest rating: it counts as a 1 and is also marked, so enough of them can remove the photograph.
  (db) => {
    addColumn(db, 'reviews', 'bin', 'INTEGER NOT NULL DEFAULT 0');
  },
  // A protected shoot cannot be removed manually or by low-rating cleanup.
  (db) => { addColumn(db, 'shoots', 'protected', 'INTEGER NOT NULL DEFAULT 0'); },
  // One hidden shoot holds the photographs that are in no photoshoot ("orphaned"). It is never listed, never pruned and never shared.
  (db) => {
    addColumn(db, 'shoots', 'unsorted', 'INTEGER NOT NULL DEFAULT 0');
    db.exec(`
      DROP TRIGGER IF EXISTS prune_shoot_after_photo_delete;
      DROP TRIGGER IF EXISTS prune_shoot_after_photo_move;
      CREATE TRIGGER prune_shoot_after_photo_delete AFTER DELETE ON photos
      WHEN NOT EXISTS (SELECT 1 FROM photos WHERE shoot_id = OLD.shoot_id) AND (SELECT unsorted FROM shoots WHERE id = OLD.shoot_id) = 0
      BEGIN
        DELETE FROM shares WHERE kind = 'shoot' AND target_id = OLD.shoot_id;
        DELETE FROM shoots WHERE id = OLD.shoot_id;
      END;
      CREATE TRIGGER prune_shoot_after_photo_move AFTER UPDATE OF shoot_id ON photos
      WHEN OLD.shoot_id != NEW.shoot_id AND NOT EXISTS (SELECT 1 FROM photos WHERE shoot_id = OLD.shoot_id) AND (SELECT unsorted FROM shoots WHERE id = OLD.shoot_id) = 0
      BEGIN
        DELETE FROM shares WHERE kind = 'shoot' AND target_id = OLD.shoot_id;
        DELETE FROM shoots WHERE id = OLD.shoot_id;
      END;
    `);
  },
  // The photograph the photographer chose as a shoot's cover; null means the highest rated one.
  (db) => { addColumn(db, 'shoots', 'cover_id', 'INTEGER'); },
  // The default review schedule changed to seven sessions; a library that already has photographs and never chose its own keeps the old one.
  (db) => {
    const saved = getSetting<Record<string, unknown>>(db, 'settings', {});
    if (!db.prepare('SELECT 1 FROM photos LIMIT 1').get()) return;
    setSetting(db, 'settings', { sessions: 4, intervals: ['1 week', '1 week', '1 week', '1 week'], ...saved });
  },
  // A private shoot's photographs are only ever sent to an AI on this server's network (Settings, AI, Keep private shoots on local AI only).
  (db) => { addColumn(db, 'shoots', 'private', 'INTEGER NOT NULL DEFAULT 0'); },
  // To do gained a "Shoot" reason (photographs in no photoshoot), which was always on before: keep it on for anyone who already chose their reasons.
  (db) => {
    const r = db.prepare("SELECT value FROM settings WHERE key = 'settings'").get() as { value: string } | undefined;
    if (!r) return;
    let v: { todoReasons?: unknown };
    try { v = JSON.parse(r.value); } catch { return; }
    if (Array.isArray(v.todoReasons) && !v.todoReasons.includes('shoot')) db.prepare("UPDATE settings SET value = ? WHERE key = 'settings'").run(JSON.stringify({ ...v, todoReasons: ['shoot', ...v.todoReasons] }));
  },
  // A photograph can be turned by quarter turns in Frames (rotation, in degrees clockwise); only its previews are turned, never the original.
  (db) => { addColumn(db, 'photos', 'rotation', 'INTEGER NOT NULL DEFAULT 0'); },
  // Subjects are gone: what was a subject is now an ordinary tag (on photographs, in the vocabulary and in a photoshoot's shared tags).
  (db) => {
    db.exec("UPDATE OR IGNORE tags SET kind = 'tag' WHERE kind = 'subject'; DELETE FROM tags WHERE kind = 'subject';");
    db.exec("INSERT OR IGNORE INTO vocab(name, kind) SELECT name, 'tag' FROM vocab WHERE kind = 'subject'; DELETE FROM vocab WHERE kind = 'subject';");
    for (const r of db.prepare("SELECT id, shared FROM shoots WHERE shared LIKE '%subjects%'").all() as { id: number; shared: string }[]) {
      try {
        const j = JSON.parse(r.shared);
        const tags = [...new Set([...(Array.isArray(j.tags) ? j.tags : []), ...(Array.isArray(j.subjects) ? j.subjects : [])])];
        db.prepare('UPDATE shoots SET shared = ? WHERE id = ?').run(JSON.stringify({ tags }), r.id);
      } catch { /* an unreadable value is left as it is */ }
    }
    const s = db.prepare("SELECT value FROM settings WHERE key = 'settings'").get() as { value: string } | undefined;
    if (!s) return;
    try {
      const v = JSON.parse(s.value) as { todoReasons?: unknown };
      if (Array.isArray(v.todoReasons) && v.todoReasons.includes('subjects')) {
        const rest = v.todoReasons.filter((x) => x !== 'subjects');
        db.prepare("UPDATE settings SET value = ? WHERE key = 'settings'").run(JSON.stringify({ ...v, todoReasons: rest.includes('tags') ? rest : [...rest, 'tags'] }));
      }
    } catch { /* an unreadable value is left as it is */ }
  },
  // Discovered gear can be hidden: it leaves the Found list and its notification goes, but the camera details on photographs stay (unlike the blacklist).
  (db) => { db.exec('CREATE TABLE IF NOT EXISTS gear_hidden (key TEXT PRIMARY KEY, name TEXT NOT NULL)'); },
  // Camera, lens, film stock and field of view are no longer copied into tags: the ones already there are removed (search reads the details themselves).
  (db) => { db.exec("DELETE FROM tags WHERE source = 'gear'; UPDATE photos SET gear_sig = '' WHERE gear_sig != ''"); },
  // Tags that only repeat the photograph's own camera, lens or film (made before camera details stopped being copied into tags, and left behind) are removed; search reads the details themselves.
  (db) => { db.exec("DELETE FROM tags WHERE EXISTS (SELECT 1 FROM photos p WHERE p.id = tags.photo_id AND lower(tags.name) IN (lower(p.camera), lower(p.lens), lower(p.raw_camera), lower(p.raw_lens), lower(p.film)) AND tags.name != '')"); },
  // Zines: a printable booklet of pages, each holding one or two photographs, or a photograph spread across two facing pages.
  (db) => { db.exec("CREATE TABLE IF NOT EXISTS zines (id INTEGER PRIMARY KEY, name TEXT NOT NULL, page_size TEXT NOT NULL DEFAULT 'a5', margin REAL NOT NULL DEFAULT 6, pages TEXT NOT NULL DEFAULT '[]', created_at TEXT NOT NULL, updated_at TEXT NOT NULL)"); },
  // A zine has a set number of pages (8, 16 or 24; 0 for one made before, which grows with its pages) and candidates, the photographs to lay out, as a composition has.
  (db) => { addColumn(db, 'zines', 'page_count', 'INTEGER NOT NULL DEFAULT 0'); addColumn(db, 'zines', 'candidates', "TEXT NOT NULL DEFAULT '[]'"); },
  // An Instagram carousel is laid out like a zine (slides for pages), so it is kept with them: its kind, and the colour round its photographs.
  (db) => { addColumn(db, 'zines', 'kind', "TEXT NOT NULL DEFAULT 'zine'"); addColumn(db, 'zines', 'colour', "TEXT NOT NULL DEFAULT 'ffffff'"); },
  // AI suggestions of three words run together ("white car sunset") become one tag each, as 17 did for four; accepted ones are left as the person took them.
  (db) => {
    const rows = (db.prepare("SELECT photo_id, name, kind FROM tags WHERE source = 'ai' AND accepted = 0").all() as { photo_id: number; name: string; kind: string }[]).filter((r) => runTogether(r.name));
    for (const r of rows) {
      db.prepare('DELETE FROM tags WHERE photo_id = ? AND name = ?').run(r.photo_id, r.name);
      for (const w of new Set(r.name.split(/\s+/).filter((x) => x && x.length <= 40))) db.prepare("INSERT OR IGNORE INTO tags(photo_id, name, source, accepted, kind) VALUES(?, ?, 'ai', 0, ?)").run(r.photo_id, w, r.kind);
    }
  },
  // Zines and carousels share a composition's Progress → Review → Done stages; Done is read-only.
  (db) => { addColumn(db, 'zines', 'stage', "TEXT NOT NULL DEFAULT 'progress'"); },
  // A calendar's start month and first day of the week (and any later kind's own settings), as JSON.
  (db) => { addColumn(db, 'zines', 'options', "TEXT NOT NULL DEFAULT '{}'"); },
  // Notebooks, calendars and cards became image sets: each keeps its photographs (those on its pages, in page order, then the other
  // candidates) and loses its pages, notes and text, which a set does not have.
  (db) => {
    const list = (s: string): unknown[] => { try { const v = JSON.parse(s); return Array.isArray(v) ? v : []; } catch { return []; } };
    const onPages = (s: string) => list(s).flatMap((p) => { const ph = (p as { photos?: unknown } | null)?.photos; return Array.isArray(ph) ? ph : []; });
    const rows = db.prepare("SELECT id, pages, candidates FROM zines WHERE kind IN ('notebook', 'calendar', 'card')").all() as { id: number; pages: string; candidates: string }[];
    const put = db.prepare("UPDATE zines SET kind = 'set', page_size = 'a5', pages = '[]', page_count = 0, options = '{}', candidates = ? WHERE id = ?");
    for (const r of rows) {
      const ids = [...onPages(r.pages), ...list(r.candidates)].filter((id): id is number => Number.isInteger(id) && (id as number) > 0);
      put.run(JSON.stringify([...new Set(ids)].slice(0, 500)), r.id);
    }
  },
];

/** The id of the hidden shoot that holds photographs that belong to no photoshoot, made the first time it is needed. */
export function unsortedShootId(db: DB): number {
  const row = db.prepare('SELECT id FROM shoots WHERE unsorted = 1').get() as { id: number } | undefined;
  if (row) return row.id;
  return Number(db.prepare("INSERT INTO shoots(name, source, imported_at, unsorted) VALUES('No shoot', 'Unsorted', ?, 1)").run(new Date().toISOString()).lastInsertRowid);
}


/** A shoot's cover: the photograph chosen for it (if still in it), else the highest average rating, else the first. */
export function shootCoverId(db: DB, shootId: number): number | null {
  const chosen = db.prepare('SELECT p.id FROM shoots s JOIN photos p ON p.id = s.cover_id AND p.shoot_id = s.id WHERE s.id = ?').get(shootId) as { id: number } | undefined;
  if (chosen) return chosen.id;
  const best = db.prepare('SELECT p.id FROM photos p LEFT JOIN reviews r ON r.photo_id = p.id WHERE p.shoot_id = ? GROUP BY p.id ORDER BY AVG(r.rating) IS NULL, AVG(r.rating) DESC, p.id LIMIT 1').get(shootId) as { id: number } | undefined;
  return best?.id ?? null;
}

export function migrate(db: DB) {
  db.exec(SCHEMA);
  let v = Number(db.pragma('user_version', { simple: true })) || 0;
  // A database created before versioning is version 1.
  if (v < 1) v = 1;
  for (let i = v - 1; i < MIGRATIONS.length; i++) {
    db.transaction(() => { MIGRATIONS[i](db); db.pragma(`user_version = ${i + 2}`); })();
  }
}

/**
 * Every library and the server's own database use one key, kept with the data folder (or FRAMES_SECRET_KEY): `keyRoot` is that folder.
 * The key is attached to the database object, so code that only holds a person's database (or the proxy for it) can still read secrets.
 */
export function attachKey(db: DB, keyRoot: string): DB {
  Object.defineProperty(db, 'frameKey', { value: keyFor(keyRoot), enumerable: false });
  encryptAll(db);
  return db;
}
const keyOf = (db: DB): Buffer | undefined => (db as unknown as { frameKey?: Buffer }).frameKey;

/** Secrets saved before encryption existed are encrypted the next time the database is opened. */
function encryptAll(db: DB) {
  const key = keyOf(db);
  if (!key) return;
  const rows = db.prepare("SELECT key, value FROM settings WHERE key LIKE 'secret:%'").all() as { key: string; value: string }[];
  const upd = db.prepare('UPDATE settings SET value = ? WHERE key = ?');
  db.transaction(() => {
    for (const r of rows) {
      let v: unknown;
      try { v = JSON.parse(r.value); } catch { continue; }
      if (typeof v === 'string' && v && !isSealed(v)) upd.run(JSON.stringify(seal(key, v)), r.key);
    }
  })();
}

export function openDb(dataDir: string, keyRoot = dataDir): DB {
  fs.mkdirSync(dataDir, { recursive: true });
  const db = new Database(path.join(dataDir, 'frames.db'));
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  migrate(db);
  return attachKey(db, keyRoot);
}

export function getSetting<T>(db: DB, key: string, fallback: T): T {
  const r = db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as { value: string } | undefined;
  if (!r) return fallback;
  const v = JSON.parse(r.value);
  return (key.startsWith('secret:') ? openSecret(db, v) : v) as T; // a secret is stored encrypted
}
/** A stored secret as the text it is (decrypted); anything else as it is. */
export function openSecret(db: DB, v: unknown): unknown {
  const key = keyOf(db);
  return key && typeof v === 'string' ? unseal(key, v) : v;
}
export function setSetting(db: DB, key: string, value: unknown) {
  const k = keyOf(db);
  if (k && key.startsWith('secret:') && typeof value === 'string' && value && !isSealed(value)) value = seal(k, value);
  db.prepare('INSERT INTO settings(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, JSON.stringify(value));
}
