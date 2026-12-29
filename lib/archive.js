import { runExtraction } from './extract.js';
import { ask } from './llm.js';
const SUMMARY_PROMPT = [
    '你在做会话归档。请为这个会话写一份结构化摘要，只输出摘要本身。',
    '必须包含以下四节（没有内容写"无"）：',
    '## 决策',
    '## 待办',
    '## 风险',
    '## 要点',
    '要求：只写仍然成立的事实；不要复述原文；不要新增未出现的信息。',
].join('\n');
export async function archiveSession(ctx, store, sessionId, cwd, route, config, opts = {}) {
    const rows = store.messagesSince(sessionId, 0);
    const rawCount = rows.length;
    const transcript = rows.map((r) => `[${r.seq}] ${String(r.meta.role ?? '')}: ${r.body}`).join('\n').slice(0, 24000);
    store.markSet(sessionId, { lastSeq: 0, lastTs: 0, count: 0, lastChars: 0 });
    const outcome = rawCount > 0
        ? await runExtraction({
            ctx,
            store,
            sessionId: sessionId,
            cwd,
            trigger: 'pressure',
            route,
            config,
            ...(opts.directives === undefined ? {} : { directives: opts.directives }),
            ...(opts.embed === undefined ? {} : { embed: opts.embed }),
        })
        : { accepted: 0, rejected: 0, directives: [] };
    const summaryId = `sum:${sessionId}:${Date.now()}`;
    if (rawCount > 0) {
        const { text } = await ask(ctx, {
            provider: route.provider,
            model: route.model,
            instruction: `${SUMMARY_PROMPT}\n\n会话：\n${transcript}`,
            sessionId: sessionId,
        });
        store.append({
            id: summaryId,
            sessionId,
            cwd,
            kind: 'summary',
            layer: 'shared',
            ts: Date.now(),
            ti: `归档摘要 ${sessionId.slice(0, 12)}`,
            body: text.length > 0 ? text : '（摘要为空）',
            meta: { archived: true, rawCount, accepted: outcome.accepted, rejected: outcome.rejected },
        });
    }
    const receipt = {
        sessionId,
        at: Date.now(),
        rawCount,
        accepted: outcome.accepted,
        rejected: outcome.rejected,
        directives: outcome.directives.length,
        summaryId: rawCount > 0 ? summaryId : '',
    };
    store.auditAdd(sessionId, 'archive', { ...receipt });
    return receipt;
}
