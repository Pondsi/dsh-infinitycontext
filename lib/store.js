import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, statSync } from 'node:fs';
import { dirname } from 'node:path';
import { cosineInt8, ftsOr, quantize, triQueryTerms, uniQueryTerms, uniText } from './text.js';
import { SCOPE_SQL, normalizeCwd } from './scope.js';
const SCHEMA = `
CREATE TABLE IF NOT EXISTS records (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  session_id TEXT NOT NULL,
  cwd TEXT NOT NULL,
  kind TEXT NOT NULL,
  layer TEXT NOT NULL,
  ts INTEGER NOT NULL,
  ti TEXT NOT NULL,
  body TEXT NOT NULL,
  meta TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS records_session ON records(session_id, kind, seq);
CREATE INDEX IF NOT EXISTS records_kind_layer ON records(kind, layer);
CREATE INDEX IF NOT EXISTS records_cwd ON records(cwd);
CREATE VIRTUAL TABLE IF NOT EXISTS fts_uni USING fts5(ti, body, tokenize='unicode61');
CREATE VIRTUAL TABLE IF NOT EXISTS fts_tri USING fts5(ti, body, tokenize='trigram');
CREATE TABLE IF NOT EXISTS vectors (
  seq INTEGER PRIMARY KEY,
  dim INTEGER NOT NULL,
  scale REAL NOT NULL,
  blob BLOB NOT NULL
);
CREATE TABLE IF NOT EXISTS grants (
  grantee TEXT NOT NULL,
  owner TEXT NOT NULL,
  PRIMARY KEY (grantee, owner)
);
CREATE TABLE IF NOT EXISTS marks (
  session_id TEXT PRIMARY KEY,
  last_seq INTEGER NOT NULL,
  last_ts INTEGER NOT NULL,
  count INTEGER NOT NULL,
  last_chars INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS uses (
  seq INTEGER PRIMARY KEY,
  n INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS transe (
  relation TEXT PRIMARY KEY,
  dim INTEGER NOT NULL,
  blob BLOB NOT NULL
);
CREATE TABLE IF NOT EXISTS feedback (
  seq INTEGER PRIMARY KEY,
  useful INTEGER NOT NULL DEFAULT 0,
  useless INTEGER NOT NULL DEFAULT 0,
  last_reason TEXT
);
CREATE TABLE IF NOT EXISTS audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER NOT NULL,
  session_id TEXT NOT NULL,
  action TEXT NOT NULL,
  detail TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS audit_ts ON audit(ts);
CREATE INDEX IF NOT EXISTS audit_action ON audit(action, ts);
`;
function toRow(r) {
    let meta = {};
    try {
        const parsed = JSON.parse(String(r.meta ?? '{}'));
        if (parsed && typeof parsed === 'object')
            meta = parsed;
    }
    catch {
        meta = {};
    }
    return {
        seq: Number(r.seq),
        id: String(r.id),
        sessionId: String(r.session_id),
        cwd: String(r.cwd),
        kind: String(r.kind),
        layer: String(r.layer),
        ts: Number(r.ts),
        ti: String(r.ti),
        body: String(r.body),
        meta,
    };
}
export class Store {
    db;
    file;
    constructor(file) {
        this.file = file;
        if (file !== ':memory:')
            mkdirSync(dirname(file), { recursive: true });
        this.db = new DatabaseSync(file);
        try {
            this.db.exec('PRAGMA journal_mode = WAL');
            this.db.exec(SCHEMA);
        }
        catch (err) {
            try {
                this.db.close();
            }
            catch {
            }
            throw err;
        }
    }
    close() {
        this.db.close();
    }
    sizeBytes() {
        if (this.file === ':memory:')
            return 0;
        try {
            return statSync(this.file).size;
        }
        catch {
            return 0;
        }
    }
    integrityOk() {
        try {
            const r = this.db.prepare('PRAGMA integrity_check').get();
            const v = String(r?.integrity_check ?? '');
            if (v !== 'ok')
                return { ok: false, reason: `integrity:${v}` };
            for (const t of ['records', 'fts_uni', 'fts_tri', 'vectors', 'grants', 'marks', 'audit']) {
                this.db.prepare(`SELECT 1 FROM ${t} LIMIT 1`).all();
            }
            return { ok: true };
        }
        catch (e) {
            return { ok: false, reason: String(e.message).slice(0, 120) };
        }
    }
    deleteDerived() {
        const rows = this.db.prepare("SELECT seq FROM records WHERE kind IN ('kb','mengdong','experience')").all();
        for (const r of rows) {
            this.db.prepare('DELETE FROM vectors WHERE seq = ?').run(r.seq);
            this.db.prepare('DELETE FROM uses WHERE seq = ?').run(r.seq);
            this.db.prepare('DELETE FROM feedback WHERE seq = ?').run(r.seq);
            this.db.prepare('DELETE FROM fts_uni WHERE rowid = ?').run(r.seq);
            this.db.prepare('DELETE FROM fts_tri WHERE rowid = ?').run(r.seq);
            this.db.prepare('DELETE FROM records WHERE seq = ?').run(r.seq);
        }
        this.db.exec('DELETE FROM transe');
        return rows.length;
    }
    resetMarks() {
        this.db.exec('DELETE FROM marks');
    }
    messageSessions() {
        const rows = this.db
            .prepare("SELECT session_id, MAX(seq) AS last FROM records WHERE kind = 'message' GROUP BY session_id ORDER BY last DESC")
            .all();
        return rows.map((r) => String(r.session_id));
    }
    sessionCwd(sessionId) {
        const r = this.db
            .prepare("SELECT cwd FROM records WHERE session_id = ? AND kind = 'message' ORDER BY seq LIMIT 1")
            .get(sessionId);
        return r?.cwd === undefined ? '' : String(r.cwd);
    }
    echoSeq(sessionId, query) {
        const q = query.trim();
        if (q.length === 0)
            return undefined;
        const rows = this.db
            .prepare("SELECT seq, body FROM records WHERE session_id = ? AND kind = 'message' ORDER BY seq DESC LIMIT 5")
            .all(sessionId);
        for (const r of rows) {
            if (String(r.body).includes(q))
                return Number(r.seq);
        }
        return undefined;
    }
    kindSeqs(ctx, kind) {
        const rows = this.db
            .prepare(`SELECT r.seq AS seq FROM records r WHERE r.kind = ? AND ${SCOPE_SQL} ORDER BY r.seq DESC`)
            .all(kind, normalizeCwd(ctx.cwd), ctx.sessionId, ctx.sessionId);
        return rows.map((r) => Number(r.seq));
    }
    revokeGrant(grantee, owner) {
        const info = this.db.prepare('DELETE FROM grants WHERE grantee = ? AND owner = ?').run(grantee, owner);
        return Number(info.changes) > 0;
    }
    listGrants() {
        const rows = this.db.prepare('SELECT grantee, owner FROM grants ORDER BY grantee, owner').all();
        return rows.map((r) => ({ grantee: String(r.grantee), owner: String(r.owner) }));
    }
    addFeedback(seq, useful, reason) {
        this.db
            .prepare('INSERT INTO feedback (seq, useful, useless, last_reason) VALUES (?,?,?,?) ' +
            'ON CONFLICT (seq) DO UPDATE SET useful = useful + ?, useless = useless + ?, last_reason = COALESCE(?, last_reason)')
            .run(seq, useful ? 1 : 0, useful ? 0 : 1, reason ?? null, useful ? 1 : 0, useful ? 0 : 1, reason ?? null);
    }
    feedbackOf(seqs) {
        const out = new Map();
        if (seqs.length === 0)
            return out;
        const marks = seqs.map(() => '?').join(',');
        const rows = this.db.prepare(`SELECT seq, useful, useless FROM feedback WHERE seq IN (${marks})`).all(...seqs);
        for (const r of rows)
            out.set(Number(r.seq), { useful: Number(r.useful), useless: Number(r.useless) });
        return out;
    }
    exportAll() {
        const records = this.db.prepare('SELECT * FROM records ORDER BY seq').all().map(toRow);
        const marks = this.db.prepare('SELECT * FROM marks').all().map((m) => ({
            sessionId: String(m.session_id),
            lastSeq: Number(m.last_seq),
            lastTs: Number(m.last_ts),
            count: Number(m.count),
            lastChars: Number(m.last_chars),
        }));
        return { records, grants: this.listGrants(), marks };
    }
    importAll(data) {
        const records = Array.isArray(data.records) ? data.records : [];
        const batch = [];
        for (const r of records) {
            const rec = r;
            if (typeof rec.id !== 'string' || typeof rec.body !== 'string')
                continue;
            batch.push({
                id: rec.id,
                sessionId: String(rec.sessionId ?? ''),
                cwd: String(rec.cwd ?? ''),
                kind: (rec.kind ?? 'message'),
                layer: (rec.layer ?? 'shared'),
                ts: Number(rec.ts ?? Date.now()),
                ti: String(rec.ti ?? ''),
                body: rec.body,
                meta: (rec.meta ?? {}),
            });
        }
        const n = this.appendMany(batch);
        for (const g of Array.isArray(data.grants) ? data.grants : []) {
            const item = g;
            if (typeof item.grantee === 'string' && typeof item.owner === 'string')
                this.grantAdd(item.grantee, item.owner);
        }
        for (const m of Array.isArray(data.marks) ? data.marks : []) {
            const item = m;
            if (typeof item.sessionId === 'string') {
                this.markSet(item.sessionId, {
                    lastSeq: Number(item.lastSeq ?? 0),
                    lastTs: Number(item.lastTs ?? 0),
                    count: Number(item.count ?? 0),
                    lastChars: Number(item.lastChars ?? 0),
                });
            }
        }
        return n;
    }
    countByKind() {
        const rows = this.db.prepare('SELECT kind, COUNT(*) AS n FROM records GROUP BY kind').all();
        return rows.map((r) => ({ kind: String(r.kind), n: Number(r.n) }));
    }
    countSince(sinceTs) {
        const r = this.db.prepare('SELECT COUNT(*) AS n FROM records WHERE ts >= ?').get(sinceTs);
        return Number(r.n);
    }
    privateCount() {
        const r = this.db.prepare("SELECT COUNT(*) AS n FROM records WHERE layer = 'private'").get();
        return Number(r.n);
    }
    grantCount() {
        const r = this.db.prepare('SELECT COUNT(*) AS n FROM grants').get();
        return Number(r.n);
    }
    missingVectorSeqs(limit) {
        const rows = this.db
            .prepare('SELECT r.seq AS seq FROM records r LEFT JOIN vectors v ON v.seq = r.seq WHERE v.seq IS NULL ORDER BY r.seq DESC LIMIT ?')
            .all(limit);
        return rows.map((r) => Number(r.seq));
    }
    vectorCoverage() {
        const v = this.db.prepare('SELECT COUNT(*) AS n FROM vectors').get();
        const r = this.db.prepare('SELECT COUNT(*) AS n FROM records').get();
        return { vectors: Number(v.n), records: Number(r.n) };
    }
    usesSummary() {
        const r = this.db.prepare('SELECT COALESCE(SUM(n), 0) AS total, COUNT(*) AS touched FROM uses').get();
        return { total: Number(r.total), touched: Number(r.touched) };
    }
    auditCounts(sinceTs) {
        const rows = this.db
            .prepare('SELECT action, COUNT(*) AS n FROM audit WHERE ts >= ? GROUP BY action ORDER BY n DESC')
            .all(sinceTs);
        return rows.map((r) => ({ action: String(r.action), n: Number(r.n) }));
    }
    auditLatest(action) {
        const r = this.db
            .prepare('SELECT ts, session_id, detail FROM audit WHERE action = ? ORDER BY id DESC LIMIT 1')
            .get(action);
        return r === undefined ? undefined : { ts: Number(r.ts), sessionId: String(r.session_id), detail: String(r.detail) };
    }
    auditDetails(action) {
        const rows = this.db.prepare('SELECT ts, detail FROM audit WHERE action = ? ORDER BY id').all(action);
        const out = [];
        for (const r of rows) {
            try {
                const parsed = JSON.parse(String(r.detail));
                if (parsed !== null && typeof parsed === 'object')
                    out.push({ ts: Number(r.ts), detail: parsed });
            }
            catch {
            }
        }
        return out;
    }
    auditExtractTotals(sinceTs) {
        const rows = this.db
            .prepare("SELECT detail FROM audit WHERE action = 'extract.run' AND ts >= ?")
            .all(sinceTs);
        let accepted = 0;
        let rejected = 0;
        for (const row of rows) {
            try {
                const parsed = JSON.parse(String(row.detail));
                if (parsed !== null && typeof parsed === 'object') {
                    const d = parsed;
                    accepted += typeof d.accepted === 'number' ? d.accepted : 0;
                    rejected += typeof d.rejected === 'number' ? d.rejected : 0;
                }
            }
            catch {
            }
        }
        return { runs: rows.length, accepted, rejected };
    }
    pruneAudit(keepTs, keepRows) {
        const byTime = this.db.prepare('DELETE FROM audit WHERE ts < ?').run(keepTs);
        const byRows = this.db
            .prepare('DELETE FROM audit WHERE id NOT IN (SELECT id FROM audit ORDER BY id DESC LIMIT ?)')
            .run(keepRows);
        return Number(byTime.changes) + Number(byRows.changes);
    }
    deleteRecord(id) {
        const row = this.rowById(id);
        if (row === undefined)
            return false;
        this.db.prepare('DELETE FROM vectors WHERE seq = ?').run(row.seq);
        this.db.prepare('DELETE FROM uses WHERE seq = ?').run(row.seq);
        this.db.prepare("DELETE FROM fts_uni WHERE rowid = ?").run(row.seq);
        this.db.prepare("DELETE FROM fts_tri WHERE rowid = ?").run(row.seq);
        const info = this.db.prepare('DELETE FROM records WHERE id = ?').run(id);
        return Number(info.changes) > 0;
    }
    deleteAll() {
        const n = this.count();
        this.db.exec('DELETE FROM vectors; DELETE FROM uses; DELETE FROM records; DELETE FROM fts_uni; DELETE FROM fts_tri; DELETE FROM marks; DELETE FROM grants;');
        return n;
    }
    append(rec) {
        const db = this.db;
        db.exec('BEGIN IMMEDIATE');
        try {
            const info = db
                .prepare('INSERT OR IGNORE INTO records (id, session_id, cwd, kind, layer, ts, ti, body, meta) VALUES (?,?,?,?,?,?,?,?,?)')
                .run(rec.id, rec.sessionId, normalizeCwd(rec.cwd), rec.kind, rec.layer, rec.ts, rec.ti, rec.body, JSON.stringify(rec.meta ?? {}));
            let seq = Number(info.lastInsertRowid);
            if (Number(info.changes) === 0) {
                const found = db.prepare('SELECT seq FROM records WHERE id = ?').get(rec.id);
                if (found === undefined)
                    throw new Error('record insert lost its row');
                db.exec('COMMIT');
                return Number(found.seq);
            }
            db.prepare('INSERT INTO fts_uni (rowid, ti, body) VALUES (?,?,?)').run(seq, uniText(rec.ti), uniText(rec.body));
            db.prepare('INSERT INTO fts_tri (rowid, ti, body) VALUES (?,?,?)').run(seq, rec.ti, rec.body);
            if (rec.vec !== undefined) {
                const { data, scale } = quantize(rec.vec);
                db.prepare('INSERT OR REPLACE INTO vectors (seq, dim, scale, blob) VALUES (?,?,?,?)').run(seq, data.length, scale, new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
            }
            db.exec('COMMIT');
            return seq;
        }
        catch (err) {
            db.exec('ROLLBACK');
            throw err;
        }
    }
    appendMany(recs) {
        if (recs.length === 0)
            return 0;
        const db = this.db;
        const insert = db.prepare('INSERT OR IGNORE INTO records (id, session_id, cwd, kind, layer, ts, ti, body, meta) VALUES (?,?,?,?,?,?,?,?,?)');
        const uni = db.prepare('INSERT INTO fts_uni (rowid, ti, body) VALUES (?,?,?)');
        const tri = db.prepare('INSERT INTO fts_tri (rowid, ti, body) VALUES (?,?,?)');
        const vec = db.prepare('INSERT OR REPLACE INTO vectors (seq, dim, scale, blob) VALUES (?,?,?,?)');
        let n = 0;
        db.exec('BEGIN IMMEDIATE');
        try {
            for (const rec of recs) {
                const info = insert.run(rec.id, rec.sessionId, normalizeCwd(rec.cwd), rec.kind, rec.layer, rec.ts, rec.ti, rec.body, JSON.stringify(rec.meta ?? {}));
                if (Number(info.changes) === 0)
                    continue;
                const seq = Number(info.lastInsertRowid);
                uni.run(seq, uniText(rec.ti), uniText(rec.body));
                tri.run(seq, rec.ti, rec.body);
                if (rec.vec !== undefined) {
                    const { data, scale } = quantize(rec.vec);
                    vec.run(seq, data.length, scale, new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
                }
                n++;
            }
            db.exec('COMMIT');
            return n;
        }
        catch (err) {
            db.exec('ROLLBACK');
            throw err;
        }
    }
    searchUni(query, ctx, limit, filter) {
        const terms = uniQueryTerms(query);
        if (terms.length === 0)
            return [];
        const rows = this.db
            .prepare(`SELECT fts_uni.rowid AS seq, fts_uni.rank AS rank
         FROM fts_uni JOIN records r ON r.seq = fts_uni.rowid
         WHERE fts_uni MATCH ? AND ${SCOPE_SQL}${filter === undefined ? '' : ` AND ${filter.sql}`}
         ORDER BY fts_uni.rank LIMIT ?`)
            .all(ftsOr(terms), normalizeCwd(ctx.cwd), ctx.sessionId, ctx.sessionId, ...(filter?.params ?? []), limit);
        return rows.map((r) => ({ seq: Number(r.seq), rank: Number(r.rank) }));
    }
    searchTri(query, ctx, limit, filter) {
        const terms = triQueryTerms(query);
        if (terms.length === 0)
            return [];
        const rows = this.db
            .prepare(`SELECT fts_tri.rowid AS seq, fts_tri.rank AS rank
         FROM fts_tri JOIN records r ON r.seq = fts_tri.rowid
         WHERE fts_tri MATCH ? AND ${SCOPE_SQL}${filter === undefined ? '' : ` AND ${filter.sql}`}
         ORDER BY fts_tri.rank LIMIT ?`)
            .all(ftsOr(terms), normalizeCwd(ctx.cwd), ctx.sessionId, ctx.sessionId, ...(filter?.params ?? []), limit);
        return rows.map((r) => ({ seq: Number(r.seq), rank: Number(r.rank) }));
    }
    vectorSearch(query, ctx, limit, cap) {
        const rows = this.db
            .prepare(`SELECT v.seq AS seq, v.blob AS blob
         FROM vectors v JOIN records r ON r.seq = v.seq
         WHERE ${SCOPE_SQL}
         ORDER BY v.seq DESC
         LIMIT ?`)
            .all(normalizeCwd(ctx.cwd), ctx.sessionId, ctx.sessionId, cap);
        const q = quantize(query).data;
        const hits = [];
        for (const row of rows) {
            const buf = row.blob;
            const data = new Int8Array(buf.buffer, buf.byteOffset, buf.byteLength);
            hits.push({ seq: Number(row.seq), cos: cosineInt8(q, data) });
        }
        hits.sort((a, b) => b.cos - a.cos || a.seq - b.seq);
        return hits.slice(0, limit);
    }
    vectorOf(seq) {
        const r = this.db.prepare('SELECT dim, scale, blob FROM vectors WHERE seq = ?').get(seq);
        if (r === undefined)
            return null;
        const buf = r.blob;
        const data = new Int8Array(buf.buffer, buf.byteOffset, buf.byteLength);
        const out = new Float32Array(r.dim);
        for (let i = 0; i < r.dim; i++)
            out[i] = (data[i] ?? 0) * r.scale;
        return out;
    }
    relationVectorGet(relation) {
        const r = this.db.prepare('SELECT dim, blob FROM transe WHERE relation = ?').get(relation);
        if (r === undefined)
            return null;
        const copy = new Uint8Array(r.blob.byteLength);
        copy.set(r.blob);
        return new Float32Array(copy.buffer, 0, Math.floor(copy.byteLength / 4));
    }
    relationVectorSet(relation, vec) {
        const bytes = new Uint8Array(vec.buffer, vec.byteOffset, vec.byteLength);
        this.db.prepare('INSERT OR REPLACE INTO transe (relation, dim, blob) VALUES (?,?,?)').run(relation, vec.length, bytes);
    }
    setVector(seq, vec) {
        const { data, scale } = quantize(vec);
        this.db
            .prepare('INSERT OR REPLACE INTO vectors (seq, dim, scale, blob) VALUES (?,?,?,?)')
            .run(seq, data.length, scale, new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
    }
    rows(seqs) {
        if (seqs.length === 0)
            return [];
        const marks = seqs.map(() => '?').join(',');
        const out = this.db.prepare(`SELECT * FROM records WHERE seq IN (${marks})`).all(...seqs);
        return out.map(toRow);
    }
    confidenceOf(row) {
        const direct = row.meta.confidence;
        if (typeof direct === 'number' && Number.isFinite(direct))
            return direct;
        const cred = row.meta.credibility;
        if (cred !== undefined && typeof cred.confidence === 'number' && Number.isFinite(cred.confidence))
            return cred.confidence;
        return 0.5;
    }
    rowById(id) {
        const r = this.db.prepare('SELECT * FROM records WHERE id = ?').get(id);
        return r === undefined ? undefined : toRow(r);
    }
    messagesSince(sessionId, afterSeq) {
        const out = this.db
            .prepare("SELECT * FROM records WHERE session_id = ? AND kind = 'message' AND seq > ? ORDER BY seq")
            .all(sessionId, afterSeq);
        return out.map(toRow);
    }
    scopedSeqs(ctx) {
        const out = this.db.prepare(`SELECT r.seq AS seq FROM records r WHERE ${SCOPE_SQL}`).all(normalizeCwd(ctx.cwd), ctx.sessionId, ctx.sessionId);
        return new Set(out.map((r) => Number(r.seq)));
    }
    recentKnowledge(ctx, limit) {
        const out = this.db
            .prepare(`SELECT r.* FROM records r
         WHERE (r.kind = 'kb' OR r.kind = 'mengdong') AND ${SCOPE_SQL}
         ORDER BY r.ts DESC LIMIT ?`)
            .all(normalizeCwd(ctx.cwd), ctx.sessionId, ctx.sessionId, limit);
        return out.map(toRow);
    }
    updateMeta(id, patch, layer) {
        const row = this.rowById(id);
        if (row === undefined)
            return false;
        const meta = { ...row.meta, ...patch };
        const info = this.db
            .prepare('UPDATE records SET meta = ?, layer = ? WHERE id = ?')
            .run(JSON.stringify(meta), layer ?? row.layer, id);
        return Number(info.changes) > 0;
    }
    markGet(sessionId) {
        const r = this.db.prepare('SELECT last_seq, last_ts, count, last_chars FROM marks WHERE session_id = ?').get(sessionId);
        if (r === undefined)
            return { lastSeq: 0, lastTs: 0, count: 0, lastChars: 0 };
        return { lastSeq: Number(r.last_seq), lastTs: Number(r.last_ts), count: Number(r.count), lastChars: Number(r.last_chars) };
    }
    markSet(sessionId, mark) {
        this.db
            .prepare('INSERT OR REPLACE INTO marks (session_id, last_seq, last_ts, count, last_chars) VALUES (?,?,?,?,?)')
            .run(sessionId, mark.lastSeq, mark.lastTs, mark.count, mark.lastChars);
    }
    noteUse(seqs) {
        const stmt = this.db.prepare('INSERT INTO uses (seq, n) VALUES (?, 1) ON CONFLICT (seq) DO UPDATE SET n = n + 1');
        for (const seq of seqs)
            stmt.run(seq);
    }
    usesOf(seqs) {
        const out = new Map();
        if (seqs.length === 0)
            return out;
        const marks = seqs.map(() => '?').join(',');
        const rows = this.db.prepare(`SELECT seq, n FROM uses WHERE seq IN (${marks})`).all(...seqs);
        for (const r of rows)
            out.set(Number(r.seq), Number(r.n));
        return out;
    }
    grantAdd(grantee, owner) {
        this.db.prepare('INSERT OR IGNORE INTO grants (grantee, owner) VALUES (?,?)').run(grantee, owner);
    }
    grantHas(grantee, owner) {
        const r = this.db.prepare('SELECT 1 AS ok FROM grants WHERE grantee = ? AND owner = ?').get(grantee, owner);
        return r !== undefined;
    }
    auditAdd(sessionId, action, detail) {
        this.db.prepare('INSERT INTO audit (ts, session_id, action, detail) VALUES (?,?,?,?)').run(Date.now(), sessionId, action, JSON.stringify(detail));
    }
    count() {
        const r = this.db.prepare('SELECT COUNT(*) AS n FROM records').get();
        return Number(r.n);
    }
    hasVectors() {
        const r = this.db.prepare('SELECT 1 AS ok FROM vectors LIMIT 1').get();
        return r !== undefined;
    }
}
