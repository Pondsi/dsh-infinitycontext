import { mkdirSync, readFileSync, renameSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
export const GLOBAL_BUDGET = 2000;
export const GLOBAL_COMPRESSED_BUDGET = 1000;
export const PROJECT_BUDGET = 1000;
const LINE_OVERHEAD = 24;
const TRIGGER = /(记住|記住|记下|以后|以後|今后|從現在起|从现在起|从今以后|下次|每次都|一律|默认|务必|remember\s+(this|that)|for\s+future|from\s+now\s+on|going\s+forward|always\s+use|by\s+default)/i;
export function projectKey(cwd) {
    return fnv1a(cwd.length > 0 ? cwd : 'default');
}
export function looksLikeDirective(text) {
    return TRIGGER.test(text);
}
export function fnv1a(s) {
    let h = 0x811c9dc5;
    for (let i = 0; i < s.length; i++) {
        h ^= s.charCodeAt(i);
        h = Math.imul(h, 0x01000193) >>> 0;
    }
    return h.toString(36);
}
function parse(text) {
    const out = [];
    for (const line of text.split(/\r?\n/)) {
        const m = line.match(/^- \[id=([a-z0-9]+) used=(\d+) at=(\d+)\] (.*)$/);
        if (m === null)
            continue;
        out.push({ id: m[1], used: Number(m[2]), createdAt: Number(m[3]), text: m[4] });
    }
    return out;
}
function serialize(items) {
    const head = '# dsh-infinitycontext 持久指令（AI 自动生成，请勿人工改写）\n';
    if (items.length === 0)
        return head;
    return head + items.map((d) => `- [id=${d.id} used=${d.used} at=${d.createdAt}] ${d.text}`).join('\n') + '\n';
}
export class DirectiveStore {
    baseDir;
    constructor(baseDir) {
        this.baseDir = baseDir;
    }
    pathOf(scope, key) {
        return scope === 'global' ? join(this.baseDir, 'quanjujiyi.md') : join(this.baseDir, 'projects', key, 'xiangmujiyi.md');
    }
    load(scope, key) {
        const file = this.pathOf(scope, key);
        if (!existsSync(file))
            return { scope, items: [] };
        try {
            return { scope, items: parse(readFileSync(file, 'utf8')) };
        }
        catch {
            return { scope, items: [] };
        }
    }
    save(scope, key, items) {
        const file = this.pathOf(scope, key);
        mkdirSync(dirname(file), { recursive: true });
        const tmp = `${file}.tmp`;
        writeFileSync(tmp, serialize(items), 'utf8');
        renameSync(tmp, file);
    }
    add(scope, key, text) {
        const clean = text.replace(/\s+/g, ' ').trim();
        const id = fnv1a(`${scope}|${key}|${clean}`);
        const budget = scope === 'global' ? GLOBAL_BUDGET : PROJECT_BUDGET;
        const set = this.load(scope, key);
        if (set.items.some((d) => d.id === id))
            return { added: false, evicted: [], id };
        const items = [...set.items, { id, text: clean, used: 0, createdAt: Date.now() }];
        const size = (list) => list.reduce((n, d) => n + d.text.length + LINE_OVERHEAD, 0);
        const evicted = [];
        while (size(items) > budget && items.length > 1) {
            let victim = 0;
            for (let i = 1; i < items.length; i++) {
                const cur = items[i];
                const best = items[victim];
                if (cur.used < best.used || (cur.used === best.used && cur.createdAt < best.createdAt))
                    victim = i;
            }
            evicted.push(items[victim].id);
            items.splice(victim, 1);
        }
        this.save(scope, key, items);
        return { added: true, evicted, id };
    }
    markUsed(scope, key, ids) {
        if (ids.length === 0)
            return;
        const set = this.load(scope, key);
        let changed = false;
        for (const item of set.items) {
            if (ids.includes(item.id)) {
                item.used += 1;
                changed = true;
            }
        }
        if (changed)
            this.save(scope, key, set.items);
    }
    render(scope, key, compress) {
        const set = this.load(scope, key);
        if (set.items.length === 0)
            return '';
        let items = [...set.items];
        const budget = scope === 'global' && compress ? GLOBAL_COMPRESSED_BUDGET : scope === 'global' ? GLOBAL_BUDGET : PROJECT_BUDGET;
        const size = (list) => list.reduce((n, d) => n + d.text.length + LINE_OVERHEAD, 0);
        while (size(items) > budget && items.length > 1) {
            let victim = 0;
            for (let i = 1; i < items.length; i++) {
                const cur = items[i];
                const best = items[victim];
                if (cur.used < best.used || (cur.used === best.used && cur.createdAt < best.createdAt))
                    victim = i;
            }
            items.splice(victim, 1);
        }
        const lines = items.map((d) => `- [${d.id} used=${d.used}] ${d.text}`);
        return scope === 'project'
            ? `<XIANGMUJIYI 优先于全局>\n${lines.join('\n')}\n</XIANGMUJIYI>`
            : `<QUANJUJIYI>\n${lines.join('\n')}\n</QUANJUJIYI>`;
    }
    ids(scope, key) {
        return this.load(scope, key).items.map((d) => d.id);
    }
}
