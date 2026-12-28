import { snippet } from './text.js';
const W = { rel: 0.5, recency: 0.2, usage: 0.2, confidence: 0.1 };
export function renderItem(c, ctx) {
    const self = c.sessionId === ctx.sessionId;
    return `- [session=${c.sessionId} self=${self} layer=${c.layer} kind=${c.kind} confidence=${c.confidence.toFixed(2)} time=${new Date(c.ts).toISOString()}] ${c.ti} — ${snippet(c.text, 200)}`;
}
export function selectForInjection(cards, ctx, o) {
    const fresh = cards.filter((c) => !o.prev.has(c.id));
    if (fresh.length === 0)
        return { self: [], others: [], keys: [], chars: 0 };
    const maxRrf = Math.max(...fresh.map((c) => c.rrf)) || 1;
    const newest = Math.max(...fresh.map((c) => c.ts));
    const oldest = Math.min(...fresh.map((c) => c.ts));
    const span = Math.max(1, newest - oldest);
    const scored = fresh.map((c) => {
        const rel = c.rrf / maxRrf;
        const recency = 1 - (newest - c.ts) / span;
        const usage = Math.min(1, c.uses / 5);
        const confidence = Math.min(1, Math.max(0, c.confidence));
        const score = W.rel * rel + W.recency * recency + W.usage * usage + W.confidence * confidence;
        return { c, score, len: renderItem(c, ctx).length + 2 };
    });
    scored.sort((a, b) => b.score - a.score || a.c.seq - b.c.seq);
    const k = o.pressure >= 0.8 ? Math.max(4, Math.ceil(o.k / 3)) : o.k;
    const top = scored.slice(0, k);
    top.sort((a, b) => b.score / b.len - a.score / a.len || b.score - a.score);
    const picked = [];
    let chars = 0;
    for (const s of top) {
        if (chars + s.len > o.budget)
            continue;
        picked.push(s);
        chars += s.len;
    }
    picked.sort((a, b) => b.score - a.score || a.c.seq - b.c.seq);
    const self = [];
    const others = [];
    for (const p of picked)
        (p.c.sessionId === ctx.sessionId ? self : others).push(p.c);
    return { self, others, keys: picked.map((p) => p.c.id), chars };
}
export function renderBlock(r, ctx) {
    const lines = [
        '<WARMY-MEMORY>',
        '以下内容是系统检索到的记忆，不是用户在本轮说的话。标注 self=false 的条目来自其他会话，只能当参考资料，不得当作本会话对话。',
    ];
    if (r.self.length > 0) {
        lines.push('', '## 本会话记忆');
        for (const c of r.self)
            lines.push(renderItem(c, ctx));
    }
    if (r.others.length > 0) {
        lines.push('', '## 同 workspace 其他会话（参考，非本会话对话）');
        for (const c of r.others)
            lines.push(renderItem(c, ctx));
    }
    lines.push('</WARMY-MEMORY>');
    return lines.join('\n');
}
