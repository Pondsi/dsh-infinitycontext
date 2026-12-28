export function interval(lo, hi) {
    return lo <= hi ? { lo, hi } : { lo: hi, hi: lo };
}
export function quJianJia(a, b) {
    return { lo: a.lo + b.lo, hi: a.hi + b.hi };
}
export function quJianJian(a, b) {
    return { lo: a.lo - b.hi, hi: a.hi - b.lo };
}
export function quJianCheng(a, b) {
    const p = [a.lo * b.lo, a.lo * b.hi, a.hi * b.lo, a.hi * b.hi];
    return { lo: Math.min(...p), hi: Math.max(...p) };
}
export function quJianChu(a, b) {
    if (b.lo <= 0 && b.hi >= 0)
        return null;
    const p = [a.lo / b.lo, a.lo / b.hi, a.hi / b.lo, a.hi / b.hi];
    return { lo: Math.min(...p), hi: Math.max(...p) };
}
export function quJianZhongXin(a) {
    return { mid: (a.lo + a.hi) / 2, rad: (a.hi - a.lo) / 2 };
}
export function quJianBaoHan(a, x) {
    return x >= a.lo && x <= a.hi;
}
export function zScore(value, mean, sigma) {
    if (sigma <= 0)
        return 0;
    return (value - mean) / sigma;
}
export function applyFrame(f, x, y) {
    const c = Math.cos(f.rot);
    const s = Math.sin(f.rot);
    return { x: f.scale * (c * x - s * y) + f.tx, y: f.scale * (s * x + c * y) + f.ty };
}
export function umeyama2d(a, b) {
    const n = Math.min(a.length, b.length);
    if (n < 2)
        return null;
    let ax = 0;
    let ay = 0;
    let bx = 0;
    let by = 0;
    for (let i = 0; i < n; i++) {
        ax += a[i]?.x ?? 0;
        ay += a[i]?.y ?? 0;
        bx += b[i]?.x ?? 0;
        by += b[i]?.y ?? 0;
    }
    ax /= n;
    ay /= n;
    bx /= n;
    by /= n;
    let sxx = 0;
    let syy = 0;
    let sxy = 0;
    let syx = 0;
    for (let i = 0; i < n; i++) {
        const pax = (a[i]?.x ?? 0) - ax;
        const pay = (a[i]?.y ?? 0) - ay;
        const pbx = (b[i]?.x ?? 0) - bx;
        const pby = (b[i]?.y ?? 0) - by;
        sxx += pax * pbx;
        syy += pay * pby;
        sxy += pax * pby;
        syx += pay * pbx;
    }
    let norm = 0;
    for (let i = 0; i < n; i++) {
        norm += ((a[i]?.x ?? 0) - ax) ** 2 + ((a[i]?.y ?? 0) - ay) ** 2;
    }
    if (norm <= 0)
        return null;
    const re = sxx + syy;
    const im = sxy - syx;
    const mag = Math.hypot(re, im);
    if (mag <= 0)
        return null;
    const scale = mag / norm;
    const rot = Math.atan2(im, re);
    const c = Math.cos(rot);
    const s = Math.sin(rot);
    return { scale, rot, tx: bx - scale * (c * ax - s * ay), ty: by - scale * (s * ax + c * ay) };
}
export function transeScore(h, r, t) {
    const n = Math.min(h.length, r.length, t.length);
    let sum = 0;
    for (let i = 0; i < n; i++) {
        const d = (h[i] ?? 0) + (r[i] ?? 0) - (t[i] ?? 0);
        sum += d * d;
    }
    return -Math.sqrt(sum);
}
export function coverageWeight(covHead, covTail) {
    const w = Math.min(covHead, covTail);
    return w < 0 ? 0 : w > 1 ? 1 : w;
}
export function logOddsPool(items) {
    const clamp = (p) => Math.min(1 - 1e-6, Math.max(1e-6, p));
    const logit = (p) => Math.log(p / (1 - p));
    let acc = 0;
    let wsum = 0;
    for (const it of items) {
        acc += it.w * logit(clamp(it.p));
        wsum += it.w;
    }
    const overall = wsum > 0 ? 1 / (1 + Math.exp(-(acc / wsum))) : 0.5;
    const fe = items[0]?.p ?? 0.5;
    const fh = items[1]?.p ?? 0.5;
    const conflict = fe * (1 - fh) + (1 - fe) * fh;
    return { overall, conflict };
}
