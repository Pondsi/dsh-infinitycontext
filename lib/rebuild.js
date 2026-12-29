import { runExtraction } from './extract.js';
import { eventToRecord } from './derive.js';
export async function rebuildFromRaw(store, ctx, route, config, cwdOf) {
    const integrity = store.integrityOk();
    if (!integrity.ok) {
        return { integrityOk: false, reason: integrity.reason, deletedDerived: 0, rescanned: 0, accepted: 0, rejected: 0 };
    }
    const deletedDerived = store.deleteDerived();
    store.resetMarks();
    let rescanned = 0;
    let accepted = 0;
    let rejected = 0;
    for (const sessionId of store.messageSessions()) {
        const outcome = await runExtraction({
            ctx,
            store,
            sessionId: sessionId,
            cwd: cwdOf(sessionId),
            trigger: 'pressure',
            route,
            config,
        });
        rescanned += outcome.scanned;
        accepted += outcome.accepted;
        rejected += outcome.rejected;
    }
    store.auditAdd('rebuild', 'rebuild.fromRaw', { deletedDerived, rescanned, accepted, rejected });
    return { integrityOk: true, deletedDerived, rescanned, accepted, rejected };
}
export async function rebuildRawFromSessions(store, source) {
    let sessions = 0;
    let records = 0;
    const list = await source.listSessions();
    for (const item of list) {
        const sessionId = String(item.id);
        let snapshot;
        try {
            snapshot = await source.readSession(item.id);
        }
        catch {
            continue;
        }
        sessions++;
        const cwd = snapshot.header?.cwd ?? '';
        for (const ev of snapshot.events ?? []) {
            const rec = eventToRecord(sessionId, cwd, ev);
            if (rec === null)
                continue;
            store.append(rec);
            records++;
        }
    }
    store.auditAdd('rebuild', 'rebuild.rawFromSessions', { sessions, records });
    return { sessions, records };
}
