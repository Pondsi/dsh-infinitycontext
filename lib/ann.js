function cosine(a, b) {
    const n = Math.min(a.length, b.length);
    let dot = 0;
    let na = 0;
    let nb = 0;
    for (let i = 0; i < n; i++) {
        const x = a[i] ?? 0;
        const y = b[i] ?? 0;
        dot += x * y;
        na += x * x;
        nb += y * y;
    }
    const denom = Math.sqrt(na) * Math.sqrt(nb);
    return denom === 0 ? 0 : dot / denom;
}
export class Hnsw {
    cfg;
    vecs = new Map();
    links = new Map();
    entry;
    top = -1;
    state;
    cosines = 0;
    constructor(cfg) {
        this.cfg = cfg;
        this.state = (cfg.seed ?? 42) >>> 0 || 1;
    }
    get size() {
        return this.vecs.size;
    }
    rand() {
        let x = this.state;
        x ^= x << 13;
        x >>>= 0;
        x ^= x >>> 17;
        x ^= x << 5;
        x >>>= 0;
        this.state = x || 1;
        return this.state / 4294967296;
    }
    sim(a, b) {
        this.cosines++;
        return cosine(a, b);
    }
    searchLayer(q, eps, ef, level, cap) {
        const visited = new Set();
        const cands = [];
        const best = [];
        for (const ep of eps) {
            const v = this.vecs.get(ep);
            if (v === undefined || visited.has(ep))
                continue;
            visited.add(ep);
            const hit = { id: ep, cos: this.sim(q, v) };
            cands.push(hit);
            best.push(hit);
        }
        while (cands.length > 0 && this.cosines < cap) {
            cands.sort((a, b) => b.cos - a.cos);
            const cur = cands.shift();
            best.sort((a, b) => a.cos - b.cos);
            if (best.length >= ef && cur.cos < (best[0]?.cos ?? Number.NEGATIVE_INFINITY))
                break;
            const neighbours = this.links.get(cur.id)?.[level] ?? [];
            for (const id of neighbours) {
                if (visited.has(id))
                    continue;
                visited.add(id);
                const v = this.vecs.get(id);
                if (v === undefined)
                    continue;
                const hit = { id, cos: this.sim(q, v) };
                cands.push(hit);
                best.push(hit);
                best.sort((a, b) => a.cos - b.cos);
                if (best.length > ef)
                    best.shift();
            }
        }
        best.sort((a, b) => b.cos - a.cos);
        return best;
    }
    insert(id, vec) {
        this.vecs.set(id, vec);
        const mL = 1 / Math.log(this.cfg.M);
        const level = Math.floor(-Math.log(this.rand() || 1e-12) * mL);
        this.links.set(id, Array.from({ length: level + 1 }, () => []));
        if (this.entry === undefined) {
            this.entry = id;
            this.top = level;
            return;
        }
        let eps = [this.entry];
        for (let lc = this.top; lc > level; lc--) {
            const found = this.searchLayer(vec, eps, 1, lc, this.cfg.maxCosines);
            if (found.length > 0)
                eps = [found[0]?.id];
        }
        for (let lc = Math.min(level, this.top); lc >= 0; lc--) {
            const found = this.searchLayer(vec, eps, this.cfg.efConstruction, lc, this.cfg.maxCosines);
            const chosen = found.slice(0, this.cfg.M).map((h) => h.id);
            const mine = this.links.get(id);
            if (mine !== undefined && mine[lc] !== undefined)
                mine[lc] = chosen;
            for (const nid of chosen) {
                const nl = this.links.get(nid);
                const cur = nl?.[lc];
                const nv = this.vecs.get(nid);
                if (nl === undefined || cur === undefined || nv === undefined)
                    continue;
                const merged = [...cur, id];
                merged.sort((a, b) => this.sim(nv, this.vecs.get(b)) - this.sim(nv, this.vecs.get(a)));
                nl[lc] = merged.slice(0, this.cfg.M);
            }
            if (found.length > 0)
                eps = found.map((h) => h.id);
        }
        if (level > this.top) {
            this.entry = id;
            this.top = level;
        }
    }
    search(q, k, ef, cap) {
        if (this.entry === undefined)
            return [];
        this.cosines = 0;
        let eps = [this.entry];
        for (let lc = this.top; lc > 0; lc--) {
            const found = this.searchLayer(q, eps, 1, lc, cap);
            if (found.length > 0)
                eps = [found[0]?.id];
        }
        return this.searchLayer(q, eps, Math.max(ef, k), 0, cap).slice(0, k);
    }
}
