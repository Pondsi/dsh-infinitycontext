import { archiveSession } from './archive.js';
import { searchWorld, suggestByTransE } from './mengdong.js';
import { recallLayered } from './recall.js';
import { memoryStats } from './stats.js';
import { normalizeCwd, visible } from './scope.js';
import { snippet } from './text.js';
export function scopeOf(agent) {
    const session = agent?.session;
    return { sessionId: String(session?.id ?? ''), cwd: session?.header.cwd ?? '' };
}
function textBlocks(text) {
    return [{ type: 'text', text }];
}
function renderCards(value) {
    const v = (value ?? {});
    const cards = Array.isArray(v.cards) ? v.cards : [];
    const searched = Array.isArray(v.searched) ? v.searched : [];
    const order = searched.map((x) => `${String(x.label)}(${String(x.hits)})`).join(' → ');
    if (cards.length === 0) {
        return v.exhausted === true
            ? `已按顺序查完所有层（${order}），确实没有相关记忆。`
            : `没有命中（已查：${order}）。`;
    }
    const lines = [
        `命中 ${cards.length} 条记忆（查找顺序：${order}；self=false 表示来自其他会话，只能当参考资料）：`,
    ];
    for (const raw of cards) {
        const c = (raw ?? {});
        lines.push(`- [seq=${String(c.seq)} self=${String(c.self)} kind=${String(c.kind)} layer=${String(c.layer)} confidence=${String(c.confidence)}] ${String(c.title)} — ${String(c.text)}`);
    }
    return lines.join('\n');
}
function renderRecord(value) {
    const v = (value ?? {});
    if (v.found !== true)
        return '该记录不存在或不在可见范围内。';
    const r = (v.record ?? {});
    return `[seq=${String(r.seq)} self=${String(r.self)} kind=${String(r.kind)} layer=${String(r.layer)}]\n${String(r.text)}`;
}
function renderWorld(value) {
    const v = (value ?? {});
    const list = Array.isArray(v.entities) ? v.entities : [];
    if (list.length === 0)
        return '世界模型里没有命中。';
    return list.map((raw) => JSON.stringify(raw)).join('\n');
}
function renderStats(value) {
    const v = (value ?? {});
    const st = v.stats ?? {};
    const storage = (st.storage ?? {});
    const recall = (st.recall ?? {});
    const extraction = (st.extraction ?? {});
    const privacy = (st.privacy ?? {});
    const mb = (Number(storage.sizeBytes ?? 0) / 1048576).toFixed(2);
    const pct = (Number(recall.vectorCoverage ?? 0) * 100).toFixed(0);
    return [
        `占用：${mb} MB，共 ${String(storage.records ?? 0)} 条（近 ${String(st.window?.days ?? 7)} 天新增 ${String(storage.addedInWindow ?? 0)} 条）`,
        `工作：向量覆盖 ${pct}%，被引用 ${String(recall.citations ?? 0)} 次 / ${String(recall.citedRecords ?? 0)} 条`,
        `抽取：${String(extraction.runs ?? 0)} 次，接受 ${String(extraction.accepted ?? 0)}，丢弃 ${String(extraction.rejected ?? 0)}`,
        `隐私：私密条目 ${String(privacy.privateRecords ?? 0)} 条，已授权 ${String(privacy.grants ?? 0)} 项`,
    ].join('\n');
}
function renderForget(value) {
    const v = (value ?? {});
    if (v.deleted !== true)
        return `未删除（${String(v.reason ?? '未获批准')}）。`;
    return `已删除 ${String(v.count ?? 0)} 条记忆。`;
}
function renderRevoke(value) {
    const v = (value ?? {});
    const left = Array.isArray(v.remaining) ? v.remaining.length : 0;
    return v.revoked === true ? `已撤销 ${String(v.count ?? 0)} 条授权，剩余 ${left} 条。` : `没有可撤销的授权（剩余 ${left} 条）。`;
}
function renderGrant(value) {
    const v = (value ?? {});
    if (v.granted === true)
        return `已获授权：现在可以读取会话 ${String(v.session)} 的私密记忆条目。`;
    return `未获授权（${String(v.reason ?? 'unknown')}）。`;
}
export function registerTools(ctx, deps) {
    const store = deps.store;
    const recallTool = {
        name: 'memory_recall',
        description: '检索跨会话记忆。查找顺序固定为：本次对话 → 已注入 → 摘要 → 抽取 → 原文；全部查完仍无命中时 exhausted=true，表示确实没有。返回条目带来源标记：self=false 表示来自其他会话，只能当参考资料，不得当作本会话对话。',
        parameters: {
            type: 'object',
            properties: {
                query: { type: 'string', description: '检索词' },
                limit: { type: 'integer', minimum: 1, maximum: 20 },
            },
            required: ['query'],
            additionalProperties: false,
        },
        output: {
            schema: {
                type: 'object',
                properties: { cards: { type: 'array' }, searched: { type: 'array' }, exhausted: { type: 'boolean' } },
                required: ['cards'],
            },
            render: (_args, value) => textBlocks(renderCards(value)),
        },
        async execute(args, exec) {
            const a = (args ?? {});
            const query = typeof a.query === 'string' ? a.query : '';
            const limit = typeof a.limit === 'number' ? Math.min(20, Math.max(1, Math.floor(a.limit))) : 8;
            const scope = scopeOf(exec.agent);
            const echo = store.echoSeq(scope.sessionId, query);
            const layered = recallLayered(store, {
                query,
                ctx: scope,
                limit,
                perChannel: 20,
                ...(echo === undefined ? {} : { exclude: new Set([echo]) }),
            });
            const cards = layered.cards;
            store.noteUse(cards.map((c) => c.seq));
            return {
                searched: layered.searched,
                exhausted: layered.exhausted,
                cards: cards.map((c) => ({
                    seq: c.seq,
                    id: c.id,
                    kind: c.kind,
                    layer: c.layer,
                    session: c.sessionId,
                    self: c.sessionId === scope.sessionId,
                    confidence: c.confidence,
                    time: new Date(c.ts).toISOString(),
                    title: c.ti,
                    text: snippet(c.text, 400),
                })),
            };
        },
    };
    const retrieveTool = {
        name: 'memory_retrieve',
        description: '按 seq 或 id 取回一条记忆的完整内容（受可见性约束；不可见时返回 found=false）。',
        parameters: {
            type: 'object',
            properties: { seq: { type: 'integer' }, id: { type: 'string' } },
            additionalProperties: false,
        },
        output: {
            schema: {
                type: 'object',
                properties: { found: { type: 'boolean' }, record: { type: 'object' } },
                required: ['found'],
            },
            render: (_args, value) => textBlocks(renderRecord(value)),
        },
        async execute(args, exec) {
            const a = (args ?? {});
            const scope = scopeOf(exec.agent);
            const row = typeof a.seq === 'number'
                ? store.rows([a.seq])[0]
                : typeof a.id === 'string'
                    ? store.rowById(a.id)
                    : undefined;
            if (row === undefined)
                return { found: false };
            if (!visible(row, scope, store.grantHas(scope.sessionId, row.sessionId)))
                return { found: false };
            store.noteUse([row.seq]);
            return {
                found: true,
                record: {
                    seq: row.seq,
                    id: row.id,
                    kind: row.kind,
                    layer: row.layer,
                    session: row.sessionId,
                    self: row.sessionId === scope.sessionId,
                    time: new Date(row.ts).toISOString(),
                    title: row.ti,
                    text: row.body,
                },
            };
        },
    };
    ctx.tools.register(recallTool);
    ctx.tools.register(retrieveTool);
    const grantTool = {
        name: 'memory_grant',
        description: '申请读取另一个会话的私密记忆条目。必须由用户在授权卡上批准；模型不能自行授权。未获批准时不得声称已授权。',
        parameters: {
            type: 'object',
            properties: { session: { type: 'string', description: '私密记忆所属的来源会话 id' } },
            required: ['session'],
            additionalProperties: false,
        },
        output: {
            schema: {
                type: 'object',
                properties: { granted: { type: 'boolean' }, session: { type: 'string' }, reason: { type: 'string' } },
                required: ['granted'],
            },
            render: (_args, value) => textBlocks(renderGrant(value)),
        },
        async execute(args, exec) {
            const a = (args ?? {});
            const owner = typeof a.session === 'string' ? a.session.trim() : '';
            const scope = scopeOf(exec.agent);
            if (owner.length === 0 || owner === scope.sessionId)
                return { granted: false, reason: 'invalid-session' };
            const agent = exec.agent;
            if (agent === undefined)
                return { granted: false, reason: 'no-agent' };
            const approval = ctx.get('approval');
            if (approval === undefined)
                return { granted: false, reason: 'approval-unavailable' };
            const outcome = await approval.request({
                agent,
                toolName: 'memory_grant',
                callId: exec.callId,
                reason: `允许会话 ${scope.sessionId} 读取会话 ${owner} 的私密记忆条目`,
                signal: exec.signal,
            });
            if (outcome !== 'allowed-once')
                return { granted: false, reason: outcome };
            store.grantAdd(scope.sessionId, owner);
            store.auditAdd(scope.sessionId, 'grant', { owner, outcome });
            return { granted: true, session: owner };
        },
    };
    ctx.tools.register(grantTool);
    const worldTool = {
        name: 'world_search',
        description: '检索世界模型（懵懂）里的事物与关系：六维坐标、双时态、好恶、可信度、否定与推论。',
        parameters: {
            type: 'object',
            properties: { query: { type: 'string' }, limit: { type: 'integer', minimum: 1, maximum: 20 } },
            required: ['query'],
            additionalProperties: false,
        },
        output: {
            schema: { type: 'object', properties: { entities: { type: 'array' } }, required: ['entities'] },
            render: (_args, value) => textBlocks(renderWorld(value)),
        },
        async execute(args, exec) {
            const a = (args ?? {});
            const query = typeof a.query === 'string' ? a.query : '';
            const limit = typeof a.limit === 'number' ? Math.min(20, Math.max(1, Math.floor(a.limit))) : 8;
            const scope = scopeOf(exec.agent);
            const entities = searchWorld(store, query, scope, limit);
            return { entities: entities.map((e) => ({ ...e })) };
        },
    };
    ctx.tools.register(worldTool);
    const statsTool = {
        name: 'memory_stats',
        description: '查看记忆概况：占用、是否在工作、抽取产出、隐私边界。只返回聚合计数，不返回明细。',
        parameters: {
            type: 'object',
            properties: { days: { type: 'integer', minimum: 1, maximum: 90 } },
            additionalProperties: false,
        },
        output: {
            schema: { type: 'object', properties: { stats: { type: 'object' } }, required: ['stats'] },
            render: (_args, value) => textBlocks(renderStats(value)),
        },
        async execute(args) {
            const a = (args ?? {});
            const days = typeof a.days === 'number' ? Math.min(90, Math.max(1, Math.floor(a.days))) : 7;
            return { stats: memoryStats(store, days) };
        },
    };
    ctx.tools.register(statsTool);
    const forgetTool = {
        name: 'memory_forget',
        description: '删除记忆。删除单条：置信度足够高时直接删除、不需要授权；置信度不足时需要用户在授权卡上批准。清空全部：始终需要授权卡。未获批准不得声称已删除。',
        parameters: {
            type: 'object',
            properties: { id: { type: 'string', description: '要删除的记录 id' }, all: { type: 'boolean', description: '清空全部记忆' } },
            additionalProperties: false,
        },
        output: {
            schema: {
                type: 'object',
                properties: { deleted: { type: 'boolean' }, count: { type: 'integer' }, reason: { type: 'string' } },
                required: ['deleted'],
            },
            render: (_args, value) => textBlocks(renderForget(value)),
        },
        async execute(args, exec) {
            const a = (args ?? {});
            const id = typeof a.id === 'string' ? a.id.trim() : '';
            const all = a.all === true;
            if (id.length === 0 && !all)
                return { deleted: false, reason: 'invalid-arguments' };
            const target = all ? undefined : store.rowById(id);
            if (!all && target === undefined)
                return { deleted: false, reason: 'not-found' };
            const confidence = target === undefined ? 0 : store.confidenceOf(target);
            const needsApproval = all || confidence < deps.forgetConfidence;
            if (needsApproval) {
                const agent = exec.agent;
                if (agent === undefined)
                    return { deleted: false, reason: 'no-agent' };
                const approval = ctx.get('approval');
                if (approval === undefined)
                    return { deleted: false, reason: 'approval-unavailable' };
                const outcome = await approval.request({
                    agent,
                    toolName: 'memory_forget',
                    callId: exec.callId,
                    reason: all ? '清空本插件的全部记忆' : `删除记忆记录 ${id}（置信度 ${confidence.toFixed(2)} 低于阈值 ${deps.forgetConfidence.toFixed(2)}）`,
                    signal: exec.signal,
                });
                if (outcome !== 'allowed-once')
                    return { deleted: false, reason: outcome };
            }
            const count = all ? store.deleteAll() : store.deleteRecord(id) ? 1 : 0;
            const scope = scopeOf(exec.agent);
            store.auditAdd(scope.sessionId, 'forget', { all, id, count, confidence, approved: needsApproval });
            return { deleted: count > 0, count };
        },
    };
    ctx.tools.register(forgetTool);
    const revokeTool = {
        name: 'memory_revoke',
        description: '撤销一条"读取其他会话私密条目"的授权。撤销是收窄权限，不需要授权卡。',
        parameters: {
            type: 'object',
            properties: {
                grantee: { type: 'string', description: '被授权的会话 id' },
                owner: { type: 'string', description: '私密条目所属的会话 id' },
                all: { type: 'boolean', description: '撤销全部授权' },
            },
            additionalProperties: false,
        },
        output: {
            schema: {
                type: 'object',
                properties: { revoked: { type: 'boolean' }, count: { type: 'integer' }, remaining: { type: 'array' } },
                required: ['revoked'],
            },
            render: (_args, value) => textBlocks(renderRevoke(value)),
        },
        async execute(args, exec) {
            const a = (args ?? {});
            const scope = scopeOf(exec.agent);
            let count = 0;
            if (a.all === true) {
                for (const g of store.listGrants()) {
                    if (store.revokeGrant(g.grantee, g.owner))
                        count++;
                }
            }
            else {
                const grantee = typeof a.grantee === 'string' ? a.grantee.trim() : '';
                const owner = typeof a.owner === 'string' ? a.owner.trim() : '';
                if (grantee.length === 0 || owner.length === 0)
                    return { revoked: false, count: 0, remaining: store.listGrants() };
                if (store.revokeGrant(grantee, owner))
                    count = 1;
            }
            store.auditAdd(scope.sessionId, 'grant.revoke', { count, all: a.all === true });
            return { revoked: count > 0, count, remaining: store.listGrants() };
        },
    };
    ctx.tools.register(revokeTool);
    const feedbackTool = {
        name: 'memory_feedback',
        description: '回报某条记忆是否有用（用于排序与淘汰）。useful=true 表示确实帮到了本轮回答。',
        parameters: {
            type: 'object',
            properties: { seq: { type: 'integer' }, useful: { type: 'boolean' }, reason: { type: 'string' } },
            required: ['seq', 'useful'],
            additionalProperties: false,
        },
        output: {
            schema: { type: 'object', properties: { recorded: { type: 'boolean' } }, required: ['recorded'] },
            render: (_args, value) => textBlocks(String(value.recorded === true ? '已记录反馈。' : '未记录。')),
        },
        async execute(args, exec) {
            const a = (args ?? {});
            if (typeof a.seq !== 'number')
                return { recorded: false };
            store.addFeedback(a.seq, a.useful === true, typeof a.reason === 'string' ? a.reason : undefined);
            store.auditAdd(scopeOf(exec.agent).sessionId, 'feedback', { seq: a.seq, useful: a.useful === true });
            return { recorded: true };
        },
    };
    ctx.tools.register(feedbackTool);
    const archiveTool = {
        name: 'memory_archive',
        description: '归档当前会话：全量抽取 + 结构化摘要 + receipt。不需要授权卡。session 参数可以省略，省略就是当前会话；不要编造 session id。',
        parameters: {
            type: 'object',
            properties: { session: { type: 'string', description: '会话 id，缺省为当前会话' } },
            additionalProperties: false,
        },
        output: {
            schema: { type: 'object', properties: { receipt: { type: 'object' } }, required: ['receipt'] },
            render: (_args, value) => textBlocks(`归档完成：${JSON.stringify(value.receipt)}`),
        },
        async execute(args, exec) {
            const a = (args ?? {});
            const agent = exec.agent;
            if (agent === undefined)
                return { receipt: { error: 'no-agent' } };
            if (deps.busy?.() === true)
                return { receipt: { error: 'rebuild-in-progress' } };
            const route = agent.model.current();
            if (route === undefined)
                return { receipt: { error: 'no-route' } };
            const cwd = agent.session.header.cwd ?? '';
            const self = String(agent.session.id);
            const requested = typeof a.session === 'string' ? a.session.trim() : '';
            let sessionId = self;
            let note;
            if (requested.length > 0 && requested !== self) {
                const targetCwd = store.sessionCwd(requested);
                if (targetCwd !== '' && normalizeCwd(targetCwd) !== normalizeCwd(cwd))
                    return { receipt: { error: 'session-not-visible' } };
                if (targetCwd === '')
                    note = 'unknown-session-archived-current';
                else
                    sessionId = requested;
            }
            const receipt = await archiveSession(ctx, store, sessionId, cwd, { provider: route.provider, model: route.model }, deps.extractConfig, {
                directives: deps.directives,
                ...(deps.embed === undefined ? {} : { embed: deps.embed }),
            });
            return { receipt: { ...receipt, ...(note === undefined ? {} : { note }) } };
        },
    };
    ctx.tools.register(archiveTool);
    const exportTool = {
        name: 'memory_export',
        description: '导出全部记忆（记录 + 授权 + 抽取标记）为 JSON，用于备份或迁移。',
        parameters: { type: 'object', properties: { limit: { type: 'integer', minimum: 1, maximum: 100000 } }, additionalProperties: false },
        output: {
            schema: { type: 'object', properties: { data: { type: 'object' }, truncated: { type: 'boolean' } }, required: ['data'] },
            render: (_args, value) => textBlocks(`已导出 ${String((value.data?.records ?? []).length)} 条记录。`),
        },
        async execute(args) {
            const a = (args ?? {});
            const limit = typeof a.limit === 'number' ? Math.min(100000, Math.max(1, Math.floor(a.limit))) : 100000;
            const all = store.exportAll();
            const truncated = all.records.length > limit;
            return { data: { ...all, records: all.records.slice(0, limit) }, truncated };
        },
    };
    ctx.tools.register(exportTool);
    const importTool = {
        name: 'memory_import',
        description: '导入 memory_export 导出的 JSON（同 id 幂等）。data 可以是对象，也可以是 JSON 字符串。',
        parameters: {
            type: 'object',
            properties: { data: { description: 'memory_export 导出的 JSON（对象或 JSON 字符串）' } },
            required: ['data'],
            additionalProperties: false,
        },
        output: {
            schema: { type: 'object', properties: { imported: { type: 'integer' }, error: { type: 'string' }, note: { type: 'string' } }, required: ['imported'] },
            render: (_args, value) => {
                const v = (value ?? {});
                if (v.error !== undefined)
                    return textBlocks(`导入失败：${String(v.error)}`);
                const n = Number(v.imported ?? 0);
                return textBlocks(n > 0 ? `已导入 ${n} 条记录。` : '没有新增记录（同 id 已存在，或数据为空）。');
            },
        },
        async execute(args) {
            const a = (args ?? {});
            let data = a.data;
            if (typeof data === 'string') {
                try {
                    data = JSON.parse(data);
                }
                catch {
                    return { imported: 0, error: 'invalid-json' };
                }
            }
            if (data === null || typeof data !== 'object')
                return { imported: 0, error: 'invalid-data' };
            return { imported: store.importAll(data) };
        },
    };
    ctx.tools.register(importTool);
    const associateTool = {
        name: 'world_associate',
        description: 'TransE 联想：给定头实体与关系，给出最可能的尾实体（需要已训练的关系向量；没有则返回空并说明）。',
        parameters: {
            type: 'object',
            properties: { seq: { type: 'integer', description: '头实体记录 seq' }, relation: { type: 'string' }, limit: { type: 'integer', minimum: 1, maximum: 20 } },
            required: ['seq', 'relation'],
            additionalProperties: false,
        },
        output: {
            schema: { type: 'object', properties: { hits: { type: 'array' }, trained: { type: 'boolean' } }, required: ['hits'] },
            render: (_args, value) => {
                const v = value;
                return textBlocks(v.trained === true ? `联想结果：${JSON.stringify(v.hits ?? [])}` : '该关系还没有训练过向量，无法联想。');
            },
        },
        async execute(args, exec) {
            const a = (args ?? {});
            if (typeof a.seq !== 'number' || typeof a.relation !== 'string')
                return { hits: [], trained: false };
            const limit = typeof a.limit === 'number' ? Math.min(20, Math.max(1, Math.floor(a.limit))) : 8;
            const trained = store.relationVectorGet(a.relation) !== null;
            const hits = suggestByTransE(store, a.seq, a.relation, scopeOf(exec.agent), limit);
            return { hits: hits.map((h) => ({ ...h })), trained };
        },
    };
    ctx.tools.register(associateTool);
}
