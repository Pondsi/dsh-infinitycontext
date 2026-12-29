import { runExtraction } from './extract.js';
import { eventToRecord } from './derive.js';
export async function rebuildFromRaw(store, ctx, route, config, opts = {}) {
    const integrity = store.integrityOk();
    if (!integrity.ok) {
        return { integrityOk: false, reason: integrity.reason, cycle: '', sessions: 0, skippedSessions: 0, rescanned: 0, accepted: 0, rejected: 0 };
    }
    const cycle = opts.cycle ?? String(Date.now());
    const max = Math.max(1, opts.maxSessions ?? 20);
    const targets = store.messageSessions().slice(0, max);
    const done = new Set(store
        .auditDetails('rebuild.session')
        .filter((a) => a.detail.cycle === cycle)
        .map((a) => String(a.detail.sessionId ?? '')));
    store.auditAdd('rebuild', 'rebuild.start', { cycle, maxSessions: max, resumed: done.size > 0 });
    let rescanned = 0;
    let accepted = 0;
    let rejected = 0;
    let sessions = 0;
    let skippedSessions = 0;
    for (const sessionId of targets) {
        if (done.has(sessionId)) {
            skippedSessions++;
            continue;
        }
        store.markSet(sessionId, { lastSeq: 0, lastTs: 0, count: 0, lastChars: 0 });
        const outcome = await runExtraction({
            ctx,
            store,
            sessionId: sessionId,
            cwd: store.sessionCwd(sessionId),
            trigger: 'pressure',
            route,
            config,
            ...(opts.directives === undefined ? {} : { directives: opts.directives }),
            ...(opts.embed === undefined ? {} : { embed: opts.embed }),
        });
        sessions++;
        rescanned += outcome.scanned;
        accepted += outcome.accepted;
        rejected += outcome.rejected;
        store.auditAdd('rebuild', 'rebuild.session', { cycle, sessionId, accepted: outcome.accepted, rejected: outcome.rejected });
    }
    store.auditAdd('rebuild', 'rebuild.fromRaw', { cycle, sessions, skippedSessions, rescanned, accepted, rejected });
    return { integrityOk: true, cycle, sessions, skippedSessions, rescanned, accepted, rejected };
}
export async function rebuildRawFromSessions(store, source) {
    let sessions = 0;
    let records = 0;
    const list = await source.listSessions();
    for (const item of list) {
        const sessionId = String(item.header?.id ?? '');
        if (sessionId.length === 0)
            continue;
        let snapshot;
        try {
            snapshot = await source.readSession(sessionId);
        }
        catch {
            continue;
        }
        sessions++;
        const cwd = snapshot.session?.cwd ?? '';
        const batch = [];
        for (const ev of snapshot.events ?? []) {
            const rec = eventToRecord(sessionId, cwd, ev);
            if (rec !== null)
                batch.push(rec);
        }
        records += store.appendMany(batch);
    }
    store.auditAdd('rebuild', 'rebuild.rawFromSessions', { sessions, records });
    return { sessions, records };
}
