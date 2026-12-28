import { snippet } from './text.js';
const RRF_K = 60;
export function recall(store, o) {
    const lists = [];
    const uni = store.searchUni(o.query, o.ctx, o.perChannel);
    if (uni.length > 0)
        lists.push({ source: 'fts_uni', ids: uni.map((h) => h.seq) });
    const tri = store.searchTri(o.query, o.ctx, o.perChannel);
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
        });
    }
    return cards;
}
