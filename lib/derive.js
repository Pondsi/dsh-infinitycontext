import { snippet, textOf } from './text.js';
export const OWN_SOURCE_KIND = 'dsh-infinitycontext';
export const MARKER = '<WARMY-MEMORY>';
export function eventToRecord(sessionId, cwd, ev) {
    const type = typeof ev.type === 'string' ? ev.type : '';
    if (type !== 'user/message' && type !== 'assistant/message' && type !== 'tool/result')
        return null;
    const outer = (ev.data ?? {});
    const data = outer.message ?? outer;
    const sourceKind = typeof data.source?.kind === 'string' ? data.source.kind : undefined;
    if (sourceKind === OWN_SOURCE_KIND)
        return null;
    if (type === 'user/message' && sourceKind !== undefined && sourceKind !== 'user')
        return null;
    const text = textOf(data.content);
    if (text.trim().length === 0)
        return null;
    if (text.includes(MARKER))
        return null;
    const seq = typeof ev.seq === 'number' ? ev.seq : 0;
    const ts = typeof ev.time === 'number' ? ev.time : Date.now();
    const role = type === 'user/message' ? 'user' : type === 'assistant/message' ? 'assistant' : 'tool';
    return {
        id: `${sessionId}:${seq}`,
        sessionId,
        cwd,
        kind: 'message',
        layer: 'shared',
        ts,
        ti: `${role}: ${snippet(text, 80)}`,
        body: text.slice(0, 8000),
        meta: { role, seq },
    };
}
