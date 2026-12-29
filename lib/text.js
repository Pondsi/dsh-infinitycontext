const CJK = /[\u2E80-\u9FFF\uF900-\uFAFF\uFF00-\uFFEF\u3040-\u30FF\uAC00-\uD7AF]/u;
const SENSITIVE = /(密码|口令|密钥|私钥|身份证|银行卡|信用卡|账号|令牌|password|passwd|secret|api[_\s-]?key|token|credential)/i;
export function looksSensitive(text) {
    return SENSITIVE.test(text);
}
export function uniText(s) {
    let out = '';
    for (const ch of s)
        out += CJK.test(ch) ? ` ${ch} ` : ch;
    return out.replace(/\s+/g, ' ').trim();
}
export function ftsPhrase(s) {
    return '"' + s.replace(/"/g, '""') + '"';
}
function dedupe(terms, cap) {
    const seen = new Set();
    const out = [];
    for (const t of terms) {
        if (t.length === 0 || seen.has(t))
            continue;
        seen.add(t);
        out.push(t);
        if (out.length >= cap)
            break;
    }
    return out;
}
export function uniQueryTerms(query) {
    const terms = [];
    const words = query.match(/[A-Za-z0-9_]{2,}/g);
    if (words !== null)
        terms.push(...words);
    const cjk = query.match(/[\u2E80-\u9FFF\uF900-\uFAFF\uFF00-\uFFEF\u3040-\u30FF\uAC00-\uD7AF]/gu);
    if (cjk !== null) {
        if (cjk.length === 1)
            terms.push(cjk[0]);
        for (let i = 0; i + 1 < cjk.length; i++)
            terms.push(`${cjk[i]} ${cjk[i + 1]}`);
    }
    return dedupe(terms, 48);
}
export function triQueryTerms(query) {
    const s = query.replace(/\s+/g, '');
    const terms = [];
    for (let i = 0; i + 3 <= s.length; i++)
        terms.push(s.slice(i, i + 3));
    return dedupe(terms, 48);
}
export function ftsOr(terms) {
    return terms.map(ftsPhrase).join(' OR ');
}
export function snippet(s, n = 200) {
    const t = s.replace(/\s+/g, ' ').trim();
    return t.length <= n ? t : t.slice(0, n);
}
export function textOf(blocks) {
    if (!Array.isArray(blocks))
        return '';
    const parts = [];
    for (const b of blocks) {
        if (b && typeof b === 'object' && b.type === 'text') {
            const t = b.text;
            if (typeof t === 'string' && t.length > 0)
                parts.push(t);
        }
    }
    return parts.join('\n');
}
export function quantize(vec) {
    let max = 0;
    for (const v of vec) {
        const a = Math.abs(v);
        if (a > max)
            max = a;
    }
    const scale = max > 0 ? max / 127 : 1;
    const data = new Int8Array(vec.length);
    for (let i = 0; i < vec.length; i++)
        data[i] = Math.round((vec[i] ?? 0) / scale);
    return { data, scale };
}
export function cosineInt8(a, b) {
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
