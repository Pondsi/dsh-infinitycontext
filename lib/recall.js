import { snippet } from './text.js';
const RRF_K = 60;
export const RECALL_LAYERS = [
    { id: 'self', label: '本次对话', filter: (ctx) => ({ sql: 'r.session_id = ?', params: [ctx.sessionId] }) },
    { id: 'injected', label: '已注入', filter: () => ({ sql: 'EXISTS (SELECT 1 FROM uses u WHERE u.seq = r.seq)', params: [] }) },
    { id: 'summary', label: '摘要', filter: () => ({ sql: "r.kind = 'summary'", params: [] }) },
    { id: 'derived', label: '抽取', filter: () => ({ sql: "r.kind IN ('kb','mengdong','experience')", params: [] }) },
    { id: 'raw', label: '原文', filter: () => ({ sql: "r.kind = 'message'", params: [] }) },
];
export function recallLayered(store, o) {
    const cards = [];
    const seen = new Set();
    const searched = [];
    for (const layer of RECALL_LAYERS) {
        const found = recall(store, { ...o, limit: o.limit - cards.length, filter: layer.filter(o.ctx) });
        const fresh = found.filter((c) => !seen.has(c.seq));
        for (const c of fresh)
            seen.add(c.seq);
        cards.push(...fresh);
        searched.push({ layer: layer.id, label: layer.label, hits: fresh.length });
        if (cards.length >= o.limit)
            break;
    }
    return { cards: cards.slice(0, o.limit), searched, exhausted: searched.length === RECALL_LAYERS.length && cards.length === 0 };
}
export function recall(store, o) {
    const lists = [];
    const uni = store.searchUni(o.query, o.ctx, o.perChannel, o.filter);
    if (uni.length > 0)
        lists.push({ source: 'fts_uni', ids: uni.map((h) => h.seq) });
    const tri = store.searchTri(o.query, o.ctx, o.perChannel, o.filter);
    if (tri.length > 0)
        lists.push({ source: 'fts_tri', ids: tri.map((h) => h.seq) });
    const cosBySeq = new Map();
    if (o.vec !== undefined && store.hasVectors()) {
        const vec = store.vectorSearch(o.vec, o.ctx, o.perChannel, 20000);
        if (vec.length > 0) {
            lists.push({ source: 'vector', ids: vec.map((h) => h.seq) });
            for (const h of vec)
                cosBySeq.set(h.seq, h.cos);
        }
    }
    if (lists.length === 0)
        return [];
    const fused = new Map();
    for (const list of lists) {
        list.ids.forEach((id, i) => {
            const cur = fused.get(id) ?? { score: 0, ranks: {} };
            if (cur.ranks[list.source] === undefined) {
                cur.ranks[list.source] = i + 1;
                cur.score += 1 / (RRF_K + i + 1);
            }
            fused.set(id, cur);
        });
    }
    const seqs = [...fused.keys()]
        .sort((a, b) => (fused.get(b)?.score ?? 0) - (fused.get(a)?.score ?? 0) || a - b)
        .slice(0, o.limit);
    const bySeq = new Map(store.rows(seqs).map((r) => [r.seq, r]));
    const uses = store.usesOf(seqs);
    const feedback = store.feedbackOf(seqs);
    const cards = [];
    for (const seq of seqs) {
        const row = bySeq.get(seq);
        const f = fused.get(seq);
        if (row === undefined || f === undefined)
            continue;
        const confidence = typeof row.meta.confidence === 'number' ? row.meta.confidence : 0.5;
        const cos = cosBySeq.get(seq);
        cards.push({
            seq,
            id: row.id,
            kind: row.kind,
            layer: row.layer,
            sessionId: row.sessionId,
            cwd: row.cwd,
            ts: row.ts,
            ti: row.ti,
            text: snippet(row.body, 400),
            ranks: f.ranks,
            rrf: f.score,
            ...(cos === undefined ? {} : { cos }),
            confidence,
            uses: uses.get(seq) ?? 0,
            ...(feedback.has(seq) ? { feedback: feedback.get(seq) } : {}),
        });
    }
    return cards;
}
