function clamp(v, cap) {
    return Math.min(Math.max(v, 0), cap);
}
export function addExperience(store, e, cap) {
    const grounded = e.basis.length > 0;
    const confidence = clamp(e.confidence, cap);
    const state = !grounded ? 'observed' : confidence >= 0.6 ? 'validated' : 'provisional';
    store.append({
        id: e.id,
        sessionId: e.sessionId,
        cwd: e.cwd,
        kind: 'experience',
        layer: e.layer,
        ts: e.ts,
        ti: `经验 ${e.taskFamily}: ${e.statement.slice(0, 60)}`,
        body: `${e.statement}\n${e.steps.map((s, i) => `${i + 1}. ${s}`).join('\n')}`,
        meta: {
            taskFamily: e.taskFamily,
            statement: e.statement,
            steps: e.steps,
            basis: e.basis,
            confidence,
            state,
            defeated: [],
            ...(e.contractVersion === undefined ? {} : { contractVersion: e.contractVersion }),
            ...(e.inputSchemaHash === undefined ? {} : { inputSchemaHash: e.inputSchemaHash }),
            ...(e.requiredCapabilities === undefined ? {} : { requiredCapabilities: e.requiredCapabilities }),
        },
    });
    store.auditAdd(e.sessionId, 'exp.add', { id: e.id, state, confidence, grounded });
    return { id: e.id, state, confidence };
}
export function defeatExperience(store, id, reason, confidence, evidence, sessionId, cap) {
    if (evidence.length === 0)
        return false;
    const row = store.rowById(id);
    if (row === undefined)
        return false;
    const defeated = Array.isArray(row.meta.defeated) ? [...row.meta.defeated] : [];
    defeated.push({ at: Date.now(), reason, confidence: clamp(confidence, cap), evidence });
    const state = confidence >= 0.6 ? 'deprecated' : row.meta.state ?? 'observed';
    store.updateMeta(id, { defeated, state });
    store.auditAdd(sessionId, 'exp.defeat', { id, reason, evidence: evidence.length, state });
    return true;
}
