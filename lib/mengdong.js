import { coverageWeight, transeScore } from './mengdong-math.js';
function clamp(v, cap) {
    return Math.min(Math.max(v, 0), cap);
}
function entityId(sessionId, name) {
    return `md:e:${sessionId}:${name}`;
}
function inferenceId(sessionId, from, to, relation) {
    return `md:${sessionId}|${from}|${to}|${relation}`;
}
function shiWuOf(row) {
    const m = row.meta;
    const str = (v, d = '') => (typeof v === 'string' ? v : d);
    const num = (v, d = 0) => (typeof v === 'number' && Number.isFinite(v) ? v : d);
    const arr = (v) => (Array.isArray(v) ? v : []);
    const cred = (m.credibility ?? {});
    return {
        name: str(m.name, row.ti),
        kind: str(m.entityKind, 'concept'),
        ...(m.size === undefined ? {} : { size: m.size }),
        ...(m.shape === undefined ? {} : { shape: m.shape }),
        ...(m.position === undefined ? {} : { position: m.position }),
        ...(m.region === undefined ? {} : { region: m.region }),
        ...(typeof m.valence === 'number' ? { valence: m.valence } : {}),
        credibility: {
            confidence: num(cred.confidence, 0.5),
            source: str(cred.source, 'experience'),
            reasoning: str(cred.reasoning),
            at: num(cred.at, row.ts),
        },
        ...(typeof m.validFrom === 'number' ? { validFrom: m.validFrom } : {}),
        ...(typeof m.validTo === 'number' ? { validTo: m.validTo } : {}),
        recordedAt: num(m.recordedAt, row.ts),
        source: str(m.source, 'experience'),
        relations: arr(m.relations),
        negations: arr(m.negations),
        inferences: arr(m.inferences),
        defeated: arr(m.defeated),
    };
}
function mergeEntity(existing, input, cap) {
    const negations = [...new Set([...existing.negations, ...input.negations])];
    const relations = [...existing.relations];
    for (const r of input.relations ?? []) {
        if (!relations.some((x) => x.to === r.to && x.relation === r.relation))
            relations.push(r);
    }
    return {
        ...existing,
        kind: input.kind.length > 0 ? input.kind : existing.kind,
        ...(input.size === undefined ? {} : { size: input.size }),
        ...(input.shape === undefined ? {} : { shape: input.shape }),
        ...(input.position === undefined ? {} : { position: input.position }),
        ...(input.region === undefined ? {} : { region: input.region }),
        ...(input.valence === undefined ? {} : { valence: input.valence }),
        ...(input.validFrom === undefined ? {} : { validFrom: input.validFrom }),
        ...(input.validTo === undefined ? {} : { validTo: input.validTo }),
        credibility: {
            confidence: clamp(input.confidence, cap),
            source: input.source ?? existing.credibility.source,
            reasoning: input.reasoning.length > 0 ? input.reasoning : existing.credibility.reasoning,
            at: input.ts,
        },
        source: input.source ?? existing.source,
        relations,
        negations,
    };
}
export function addEntity(store, e, cap) {
    if (e.name.trim().length === 0)
        return false;
    const id = e.id.length > 0 ? e.id : entityId(e.sessionId, e.name);
    const existingRow = store.rowById(id);
    const base = existingRow === undefined
        ? {
            name: e.name,
            kind: e.kind,
            credibility: { confidence: clamp(e.confidence, cap), source: e.source ?? 'experience', reasoning: e.reasoning, at: e.ts },
            recordedAt: e.ts,
            source: e.source ?? 'experience',
            relations: [],
            negations: [],
            inferences: [],
            defeated: [],
        }
        : shiWuOf(existingRow);
    const merged = mergeEntity(base, e, cap);
    if (existingRow !== undefined) {
        store.updateMeta(id, { type: 'entity', ...merged }, e.layer);
    }
    else {
        store.append({
            id,
            sessionId: e.sessionId,
            cwd: e.cwd,
            kind: 'mengdong',
            layer: e.layer,
            ts: e.ts,
            ti: `实体 ${merged.name}`,
            body: `${merged.name}（${merged.kind}）`,
            meta: { type: 'entity', ...merged },
        });
    }
    store.auditAdd(e.sessionId, 'md.entity', { id, name: merged.name, confidence: merged.credibility.confidence });
    return true;
}
export function entityOf(store, id) {
    const row = store.rowById(id);
    return row === null || row === undefined ? null : shiWuOf(row);
}
export function addNegation(store, id, text, sessionId) {
    const row = store.rowById(id);
    if (row === undefined || text.trim().length === 0)
        return false;
    const entity = shiWuOf(row);
    if (entity.negations.includes(text))
        return true;
    store.updateMeta(id, { negations: [...entity.negations, text] });
    store.auditAdd(sessionId, 'md.negation', { id, text });
    return true;
}
export function addRelation(store, id, rel, sessionId, cap) {
    const row = store.rowById(id);
    if (row === undefined || rel.to.trim().length === 0 || rel.relation.trim().length === 0)
        return false;
    const entity = shiWuOf(row);
    if (entity.relations.some((r) => r.to === rel.to && r.relation === rel.relation))
        return true;
    const next = { ...rel, confidence: clamp(rel.confidence, cap) };
    store.updateMeta(id, { relations: [...entity.relations, next] });
    store.auditAdd(sessionId, 'md.relation', { id, to: rel.to, relation: rel.relation });
    return true;
}
export function addInference(store, i, cap) {
    if (i.evidence.length === 0)
        return null;
    if (i.reasoning.trim().length === 0)
        return null;
    const id = inferenceId(i.sessionId, i.from, i.to, i.relation);
    const capped = clamp(i.confidence, cap);
    const existing = store.rowById(id);
    if (existing !== undefined) {
        const entity = shiWuOf(existing);
        const inferences = [...entity.inferences];
        const idx = inferences.findIndex((x) => x.basis === i.basis);
        if (idx >= 0) {
            const cur = inferences[idx];
            inferences[idx] = { ...cur, confidence: Math.max(cur.confidence, capped), evidence: [...cur.evidence, ...i.evidence] };
        }
        else {
            inferences.push({ basis: i.basis, reasoning: i.reasoning, confidence: capped, evidence: i.evidence, count: 1 });
        }
        const count = inferences.length;
        const mean = inferences.reduce((n, x) => n + x.confidence, 0) / count;
        const confidence = Math.min(mean, cap);
        store.updateMeta(id, { inferences, count, confidence, lastEvidence: i.evidence });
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
            inferences: [{ basis: i.basis, reasoning: i.reasoning, confidence: capped, evidence: i.evidence, count: 1 }],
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
    const entity = shiWuOf(row);
    const defeated = [...entity.defeated, { at: Date.now(), reason, confidence: clamp(confidence, cap), evidence }];
    const prev = entity.inferences.length > 0 ? entity.inferences.reduce((n, x) => n + x.confidence, 0) / entity.inferences.length : row.meta.confidence ?? 0;
    store.updateMeta(id, { defeated, confidence: clamp(prev * (1 - clamp(confidence, cap)), cap) });
    store.auditAdd(sessionId, 'md.defeat', { id, reason, evidence: evidence.length });
    return true;
}
export function searchWorld(store, query, ctx, limit) {
    const hits = [...store.searchUni(query, ctx, limit), ...store.searchTri(query, ctx, limit)];
    const seqs = [...new Set(hits.map((h) => h.seq))];
    const rows = store.rows(seqs).filter((r) => r.kind === 'mengdong');
    return rows.map(shiWuOf);
}
export function trainTransE(store, triples, opts) {
    const dim = 512;
    let updated = 0;
    for (let epoch = 0; epoch < opts.epochs; epoch++) {
        for (const t of triples) {
            const h = store.vectorOf(t.head);
            const tl = store.vectorOf(t.tail);
            if (h === null || tl === null)
                continue;
            const r = store.relationVectorGet(t.relation) ?? new Float32Array(dim);
            const w = coverageWeight(1, 1);
            const neg = store.vectorOf(triples[(updated + 1) % triples.length]?.tail ?? t.tail);
            if (neg === null)
                continue;
            const posScore = transeScore(h, r, tl);
            const negScore = transeScore(h, r, neg);
            if (posScore - negScore + opts.margin <= 0)
                continue;
            const lr = opts.lr * w;
            for (let i = 0; i < dim; i++) {
                const hv = h[i] ?? 0;
                const tv = tl[i] ?? 0;
                const nv = neg[i] ?? 0;
                const rv = r[i] ?? 0;
                h[i] = hv + lr * (tv - nv);
                r[i] = rv + lr * (tv - nv);
                tl[i] = tv - lr * (hv + rv - tv);
                neg[i] = nv + lr * (hv + rv - nv);
            }
            store.relationVectorSet(t.relation, r);
            updated++;
        }
    }
    return updated;
}
export function suggestByTransE(store, headSeq, relation, ctx, limit) {
    const h = store.vectorOf(headSeq);
    const r = store.relationVectorGet(relation);
    if (h === null || r === null)
        return [];
    const candidates = store.rows([...store.scopedSeqs(ctx)]);
    const out = [];
    for (const row of candidates) {
        if (row.kind !== 'mengdong' || row.seq === headSeq)
            continue;
        const t = store.vectorOf(row.seq);
        if (t === null)
            continue;
        out.push({ seq: row.seq, score: transeScore(h, r, t) });
    }
    out.sort((a, b) => b.score - a.score || a.seq - b.seq);
    return out.slice(0, limit);
}
