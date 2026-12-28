function clamp(v, cap) {
    return Math.min(Math.max(v, 0), cap);
}
export function addEntity(store, e, cap) {
    if (e.name.trim().length === 0)
        return false;
    const confidence = clamp(e.confidence, cap);
    store.append({
        id: e.id,
        sessionId: e.sessionId,
        cwd: e.cwd,
        kind: 'mengdong',
        layer: e.layer,
        ts: e.ts,
        ti: `实体 ${e.name}`,
        body: `${e.name}（${e.kind}）`,
        meta: {
            type: 'entity',
            name: e.name,
            entityKind: e.kind,
            valence: e.valence ?? null,
            confidence,
            reasoning: e.reasoning,
            negations: e.negations,
            defeated: [],
        },
    });
    store.auditAdd(e.sessionId, 'md.entity', { id: e.id, name: e.name, confidence });
    return true;
}
export function addInference(store, i, cap) {
    if (i.evidence.length === 0)
        return null;
    if (i.reasoning.trim().length === 0)
        return null;
    const id = `md:${i.sessionId}|${i.from}|${i.to}|${i.relation}`;
    const capped = clamp(i.confidence, cap);
    const existing = store.rowById(id);
    if (existing !== undefined) {
        const count = (typeof existing.meta.count === 'number' ? existing.meta.count : 1) + 1;
        const prev = typeof existing.meta.confidence === 'number' ? existing.meta.confidence : 0;
        const confidence = Math.min((prev * (count - 1) + capped) / count, cap);
        store.updateMeta(id, { count, confidence, lastEvidence: i.evidence });
        store.auditAdd(i.sessionId, 'md.inference.merge', { id, count, confidence });
        return { id, count, confidence };
    }
    store.append({
        id,
        sessionId: i.sessionId,
        cwd: i.cwd,
        kind: 'mengdong',
        layer: i.layer,
        ts: i.ts,
        ti: `推论 ${i.from} → ${i.to}`,
        body: `${i.from} ${i.relation} ${i.to}`,
        meta: {
            type: 'inference',
            from: i.from,
            to: i.to,
            relation: i.relation,
            basis: i.basis,
            reasoning: i.reasoning,
            confidence: capped,
            count: 1,
            evidence: i.evidence,
            origin: 'inferred',
            defeated: [],
        },
    });
    store.auditAdd(i.sessionId, 'md.inference.add', { id, confidence: capped, evidence: i.evidence.length });
    return { id, count: 1, confidence: capped };
}
export function defeatInference(store, id, reason, confidence, evidence, sessionId, cap) {
    if (evidence.length === 0)
        return false;
    const row = store.rowById(id);
    if (row === undefined)
        return false;
    const defeated = Array.isArray(row.meta.defeated) ? [...row.meta.defeated] : [];
    defeated.push({ at: Date.now(), reason, confidence: clamp(confidence, cap), evidence });
    const prev = typeof row.meta.confidence === 'number' ? row.meta.confidence : 0;
    store.updateMeta(id, { defeated, confidence: clamp(prev * (1 - clamp(confidence, cap)), cap) });
    store.auditAdd(sessionId, 'md.defeat', { id, reason, evidence: evidence.length });
    return true;
}
