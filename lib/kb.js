function clamp(v, cap) {
    return Math.min(Math.max(v, 0), cap);
}
export function addKnowledge(store, k, cap) {
    const grounded = k.evidence.length > 0;
    const confidence = clamp(k.confidence, cap);
    let state = 'observed';
    if (grounded && k.origin === 'observed' && confidence >= 0.6)
        state = 'validated';
    else if (grounded)
        state = 'provisional';
    store.append({
        id: k.id,
        sessionId: k.sessionId,
        cwd: k.cwd,
        kind: 'kb',
        layer: k.layer,
        ts: k.ts,
        ti: `${k.subject}: ${k.statement.slice(0, 60)}`,
        body: k.statement,
        meta: { subject: k.subject, origin: k.origin, confidence, evidence: k.evidence, state, defeated: [] },
    });
    store.auditAdd(k.sessionId, 'kb.add', { id: k.id, state, confidence, grounded });
    return { id: k.id, state, confidence };
}
export function defeatKnowledge(store, id, d, sessionId, cap) {
    if (d.evidence.length === 0)
        return false;
    const row = store.rowById(id);
    if (row === undefined)
        return false;
    const defeated = Array.isArray(row.meta.defeated) ? [...row.meta.defeated] : [];
    defeated.push({ at: Date.now(), reason: d.reason, confidence: clamp(d.confidence, cap), evidence: d.evidence });
    const current = typeof row.meta.state === 'string' ? row.meta.state : 'observed';
    const next = d.confidence >= 0.6 ? 'deprecated' : current;
    store.updateMeta(id, { defeated, state: next });
    store.auditAdd(sessionId, 'kb.defeat', { id, reason: d.reason, evidence: d.evidence.length, state: next });
    return true;
}
export function promoteKnowledge(store, id, to, explicit, sessionId) {
    const row = store.rowById(id);
    if (row === undefined)
        return false;
    if (row.layer === to)
        return true;
    if (row.layer === 'private' && to === 'shared' && !explicit)
        return false;
    store.updateMeta(id, { promotedAt: Date.now() }, to);
    store.auditAdd(sessionId, 'kb.promote', { id, from: row.layer, to, explicit });
    return true;
}
