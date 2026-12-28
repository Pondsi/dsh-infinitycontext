import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
const DIM = 512;
const MAX_LEN = 512;
const CJK = /[\u2E80-\u9FFF\uF900-\uFAFF\uFF00-\uFFEF\u3040-\u30FF\uAC00-\uD7AF]/u;
function basicTokens(text) {
    const out = [];
    let buf = '';
    const flush = () => {
        if (buf.length > 0) {
            out.push(buf);
            buf = '';
        }
    };
    for (const ch of text.toLowerCase()) {
        if (CJK.test(ch)) {
            flush();
            out.push(ch);
        }
        else if (/[a-z0-9]/.test(ch))
            buf += ch;
        else if (/\s/.test(ch))
            flush();
        else {
            flush();
            out.push(ch);
        }
    }
    flush();
    return out;
}
export class Embedder {
    vocab;
    session;
    ort;
    cls;
    sep;
    unk;
    constructor(vocab, session, ort, cls, sep, unk) {
        this.vocab = vocab;
        this.session = session;
        this.ort = ort;
        this.cls = cls;
        this.sep = sep;
        this.unk = unk;
    }
    static async create(modelDir) {
        try {
            const dir = modelDir ?? join(dirname(fileURLToPath(import.meta.url)), '..', 'assets', 'model');
            const vocab = new Map();
            readFileSync(join(dir, 'vocab.txt'), 'utf8')
                .split(/\r?\n/)
                .forEach((t, i) => {
                if (t.length > 0 && !vocab.has(t))
                    vocab.set(t, i);
            });
            const ort = await import('onnxruntime-web');
            ort.env.wasm.numThreads = 1;
            ort.env.logLevel = 'error';
            const session = await ort.InferenceSession.create(join(dir, 'model_quantized.onnx'));
            return new Embedder(vocab, session, ort, vocab.get('[CLS]') ?? 101, vocab.get('[SEP]') ?? 102, vocab.get('[UNK]') ?? 100);
        }
        catch {
            return null;
        }
    }
    get dim() {
        return DIM;
    }
    wordpiece(token) {
        if (this.vocab.has(token))
            return [token];
        const pieces = [];
        let start = 0;
        while (start < token.length) {
            let end = token.length;
            let cur = null;
            while (start < end) {
                const sub = start > 0 ? `##${token.slice(start, end)}` : token.slice(start, end);
                if (this.vocab.has(sub)) {
                    cur = sub;
                    break;
                }
                end--;
            }
            if (cur === null)
                return ['[UNK]'];
            pieces.push(cur);
            start = end;
        }
        return pieces;
    }
    encode(text) {
        const ids = [this.cls];
        for (const token of basicTokens(text)) {
            for (const piece of this.wordpiece(token)) {
                if (ids.length >= MAX_LEN - 1)
                    break;
                ids.push(this.vocab.get(piece) ?? this.unk);
            }
        }
        ids.push(this.sep);
        return ids;
    }
    async embed(text) {
        const ids = this.encode(text);
        const len = ids.length;
        const feeds = {
            input_ids: new this.ort.Tensor('int64', BigInt64Array.from(ids.map((n) => BigInt(n))), [1, len]),
            attention_mask: new this.ort.Tensor('int64', BigInt64Array.from(ids.map(() => 1n)), [1, len]),
            token_type_ids: new this.ort.Tensor('int64', BigInt64Array.from(ids.map(() => 0n)), [1, len]),
        };
        const out = await this.session.run(feeds);
        const first = Object.values(out)[0];
        const data = first?.data;
        const v = new Float32Array(DIM);
        if (data === undefined)
            return v;
        for (let i = 0; i < DIM; i++)
            v[i] = data[i] ?? 0;
        let norm = 0;
        for (const x of v)
            norm += x * x;
        norm = Math.sqrt(norm) || 1;
        for (let i = 0; i < DIM; i++)
            v[i] = (v[i] ?? 0) / norm;
        return v;
    }
}
