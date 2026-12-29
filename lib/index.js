import { renameSync, unlinkSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import BasicCompactionEngine from '@deepseek-ai/dsh-compaction-basic';
import { createUserMessage } from '@deepseek-ai/dsh-llm';
import { Config as ConfigSchema } from './config.js';
import { MARKER, OWN_SOURCE_KIND, eventToRecord } from './derive.js';
import { DirectiveStore, allowsGlobal, applyDirectives, isStrongDirective, projectKey } from './directives.js';
import { runExtraction } from './extract.js';
import { ITEM_LEGEND, renderBlock, selectForInjection } from './inject.js';
import { ask } from './llm.js';
import { recall } from './recall.js';
import { rebuildFromRaw, rebuildRawFromSessions } from './rebuild.js';
import { Embedder } from './embedder.js';
import { Store } from './store.js';
import { textOf } from './text.js';
import { registerTools } from './tools.js';
export const name = 'infinity-context';
export const inject = ['llm', 'tokenMeter', 'sessions', 'tools'];
const DEFAULTS = {
    contextPercent: 80,
    dataDir: '',
    injectK: 12,
    injectChars: 1600,
    hotMax: 200,
    extractMinEvents: 20,
    extractMinChars: 4000,
    extractMinIntervalMs: 600000,
    autoConfidenceCap: 0.85,
    embedding: true,
    modelDir: '',
    forgetConfidence: 0.85,
};
const SUMMARY_INSTRUCTION = [
    '你在做上下文检查点压缩。请为接续任务的另一个模型写一份交接摘要，只输出摘要本身，不要调用任何工具。',
    '',
    '必须包含以下四节（没有内容的节写"无"）：',
    '## 决策',
    '## 待办',
    '## 风险',
    '## 要点',
    '',
    '要求：只写仍然成立的事实；保留继续工作所必需的数据、约束与用户偏好；不要复述原文，不要新增未出现的信息。',
].join('\n');
const MEMORY_LABEL = /(memory|memories|recall|knowledge[-_ ]?base)/i;
const DERIVED_ACTIONS = ['kb.add', 'md.entity', 'md.inference.add', 'exp.add'];
function lastUserText(messages) {
    for (let i = messages.length - 1; i >= 0; i--) {
        const m = messages[i];
        if (m === undefined || m.role !== 'user')
            continue;
        const t = textOf(m.content).trim();
        if (t.length === 0 || t.includes(MARKER))
            continue;
        return t.slice(0, 500);
    }
    return '';
}
export default class InfinityContext extends BasicCompactionEngine {
    static Config = ConfigSchema;
    static inject = Array.from(new Set([...(BasicCompactionEngine.inject ?? []), 'llm', 'tokenMeter', 'sessions', 'tools']));
    store;
    cfg;
    prevKeys = new Set();
    prevOrder = [];
    sessions = new Map();
    lastSweep = 0;
    lastPrune = 0;
    directives;
    embedder = null;
    embedQueue = Promise.resolve();
    pendingEmbeds = 0;
    pendingDerivedRebuild = false;
    resumeCycle;
    rebuilding = false;
    disposed = false;
    constructor(ctx, config = {}) {
        const cfg = { ...DEFAULTS, ...config };
        const thresholdRatio = cfg.contextPercent / 100;
        super(ctx, {
            thresholdRatio,
            retainRatio: Math.min(0.16, thresholdRatio / 2),
            headroomTokens: 0,
            maxTokens: 4096,
            auto: true,
        });
        this.cfg = cfg;
        const profile = ctx.get?.('profileContext');
        const profileName = typeof profile?.name === 'string' && profile.name.length > 0 ? profile.name : 'default';
        const dir = cfg.dataDir.length > 0 ? cfg.dataDir : path.join(os.homedir(), '.dsh-infinitycontext', profileName);
        this.store = this.openStore(path.join(dir, 'memory.db'));
        this.directives = new DirectiveStore(dir);
        if (cfg.embedding) {
            void Embedder.create(cfg.modelDir.length > 0 ? cfg.modelDir : undefined).then((e) => {
                this.embedder = e;
                void this.backfillVectors();
            });
        }
        ctx.on('session/event', (session, event) => {
            if (this.disposed)
                return;
            const sessionId = session.id;
            const cwd = session.header.cwd ?? '';
            const prev = this.sessions.get(sessionId);
            this.sessions.set(sessionId, { cwd, ...(prev?.route === undefined ? {} : { route: prev.route }) });
            const rec = eventToRecord(sessionId, cwd, event);
            if (rec !== null) {
                this.enqueueEmbed(this.store.append(rec), rec.body);
                if (rec.meta?.role === 'user' && isStrongDirective(rec.body)) {
                    try {
                        const scope = allowsGlobal(rec.body) ? 'global' : 'project';
                        const applied = applyDirectives(this.directives, cwd, [{ scope, text: rec.body }]);
                        this.store.auditAdd(sessionId, 'directive.add', {
                            via: 'event',
                            scope,
                            added: applied.added,
                            evicted: applied.evicted,
                            skipped: applied.skipped,
                        });
                    }
                    catch {
                    }
                }
            }
        });
        ctx.on('agent/pre-step', async (payload, next) => {
            const decision = await next();
            if (decision.kind !== 'enter')
                return decision;
            try {
                const agent = payload.agent;
                const sessionId = agent.session.id;
                const cwd = agent.session.header.cwd ?? '';
                const route = agent.model.current();
                if (route !== undefined) {
                    this.sessions.set(sessionId, { cwd, route: { provider: route.provider, model: route.model } });
                    if (this.pendingDerivedRebuild) {
                        this.pendingDerivedRebuild = false;
                        void this.rebuildDerived({ provider: route.provider, model: route.model });
                    }
                }
                this.sweepOtherMemoryPlugins(ctx);
                const incoming = Array.isArray(payload.messages) ? payload.messages : [];
                const injected = await this.buildInjection(sessionId, cwd, incoming, agent.session);
                if (injected !== null)
                    return { ...decision, messages: [injected, ...decision.messages] };
            }
            catch {
            }
            return decision;
        }, { prepend: true });
        registerTools(ctx, {
            store: this.store,
            directives: this.directives,
            forgetConfidence: cfg.forgetConfidence,
            extractConfig: cfg,
            busy: () => this.rebuilding,
            ...(cfg.embedding ? { embed: this.embedText } : {}),
        });
        void this.autoMaintain();
        this.sweepOtherMemoryPlugins(ctx, true);
        const settings = ctx.get?.('settings');
        settings?.configure?.({ auto: true }, ctx.fiber);
        const timer = setInterval(() => {
            if (this.disposed)
                return;
            void this.runIdle();
            if (Date.now() - this.lastPrune > 86_400_000) {
                this.lastPrune = Date.now();
                try {
                    this.store.pruneAudit(Date.now() - 30 * 86_400_000, 5000);
                }
                catch {
                }
            }
        }, 60000);
        ctx.effect(() => () => {
            this.disposed = true;
            clearInterval(timer);
            this.store.close();
        });
    }
    async buildInjection(sessionId, cwd, messages, session) {
        const query = lastUserText(messages);
        if (query.length === 0)
            return null;
        const scope = { sessionId, cwd };
        let vec;
        const embedder = this.embedder;
        if (embedder !== null) {
            try {
                vec = await embedder.embed(query);
            }
            catch {
                vec = undefined;
            }
        }
        const echo = this.store.echoSeq(sessionId, query);
        const cards = recall(this.store, {
            query,
            ctx: scope,
            limit: 40,
            perChannel: 20,
            ...(vec === undefined ? {} : { vec }),
            ...(echo === undefined ? {} : { exclude: new Set([echo]) }),
        });
        if (cards.length === 0)
            return null;
        const hot = cards.length > this.cfg.hotMax
            ? [...cards].sort((a, b) => b.ts - a.ts || b.uses - a.uses).slice(0, this.cfg.hotMax)
            : cards;
        const picked = selectForInjection(hot, scope, {
            k: this.cfg.injectK,
            budget: this.cfg.injectChars,
            prev: this.prevKeys,
            pressure: this.pressureOf(session),
        });
        const directives = [
            this.directives.render('project', projectKey(cwd), false),
            this.directives.render('global', '', this.pressureOf(session) >= 0.8),
        ]
            .filter((t) => t.length > 0)
            .join('\n');
        if (picked.keys.length === 0 && directives.length === 0)
            return null;
        for (const key of picked.keys)
            this.remember(key);
        this.store.noteUse([...picked.self, ...picked.others].map((c) => c.seq));
        const body = [
            directives.length > 0 ? `${directives}\n项目级指令优先于全局指令；冲突时以项目级为准。` : '',
            picked.keys.length > 0 ? `${ITEM_LEGEND}\n${renderBlock(picked, scope)}` : '',
        ]
            .filter((t) => t.length > 0)
            .join('\n');
        return createUserMessage({
            content: [{ type: 'text', text: body }],
            source: { kind: OWN_SOURCE_KIND, form: 'recall' },
        });
    }
    async autoMaintain() {
        try {
            const integrity = this.store.integrityOk();
            let rebuilt = false;
            if (!integrity.ok) {
                const broken = `${this.store.file}.corrupt-${Date.now()}`;
                try {
                    this.store.close();
                    renameSync(this.store.file, broken);
                }
                catch {
                }
                this.store = new Store(this.store.file);
                this.store.auditAdd('startup', 'rebuild.corrupt', { reason: integrity.reason, moved: broken });
                rebuilt = true;
            }
            if (this.store.count() === 0) {
                const query = this.ctx.get?.('sessionQuery');
                if (query !== undefined) {
                    const raw = await rebuildRawFromSessions(this.store, query);
                    this.store.auditAdd('startup', 'rebuild.raw', { ...raw });
                    rebuilt = rebuilt || raw.records > 0;
                }
            }
            const kinds = new Map(this.store.countByKind().map((k) => [k.kind, k.n]));
            const raw = kinds.get('message') ?? 0;
            const derived = (kinds.get('kb') ?? 0) + (kinds.get('mengdong') ?? 0) + (kinds.get('experience') ?? 0);
            const tsOf = (action) => this.store.auditLatest(action)?.ts ?? 0;
            const lastDerivedAdd = Math.max(...DERIVED_ACTIONS.map(tsOf));
            const lastRawRebuild = Math.max(tsOf('rebuild.corrupt'), tsOf('rebuild.rawFromSessions'));
            const lastRebuildDone = tsOf('rebuild.fromRaw');
            const started = this.store.auditLatest('rebuild.start');
            const interrupted = started !== undefined && started.ts > lastRebuildDone;
            const needFromLoss = derived === 0 && lastDerivedAdd > lastRebuildDone;
            const needFromRawRebuild = derived === 0 && lastRawRebuild > lastRebuildDone;
            this.resumeCycle = undefined;
            if (interrupted) {
                try {
                    const parsed = JSON.parse(started?.detail ?? '{}');
                    const cycle = parsed.cycle;
                    if (typeof cycle === 'string' && cycle.length > 0)
                        this.resumeCycle = cycle;
                }
                catch {
                }
            }
            if (raw > 0 && (interrupted || rebuilt || needFromLoss || needFromRawRebuild)) {
                this.pendingDerivedRebuild = true;
            }
        }
        catch {
        }
    }
    async rebuildDerived(route) {
        if (this.rebuilding || this.disposed)
            return;
        this.rebuilding = true;
        try {
            const report = await rebuildFromRaw(this.store, this.ctx, route, this.cfg, {
                maxSessions: 20,
                directives: this.directives,
                ...(this.resumeCycle === undefined ? {} : { cycle: this.resumeCycle }),
                ...(this.cfg.embedding ? { embed: this.embedText } : {}),
            });
            this.resumeCycle = undefined;
            if (!this.disposed)
                this.store.auditAdd('startup', 'rebuild.done', { ...report });
        }
        catch {
            if (!this.disposed) {
                try {
                    this.store.auditAdd('startup', 'rebuild.failed', {});
                }
                catch {
                }
            }
        }
        finally {
            this.rebuilding = false;
        }
    }
    openStore(file) {
        try {
            return new Store(file);
        }
        catch (e) {
            const reason = String(e.message ?? '').slice(0, 120);
            const moved = `${file}.corrupt-${Date.now()}`;
            let handled = false;
            try {
                renameSync(file, moved);
                handled = true;
            }
            catch {
                if (/not a database|malformed/i.test(reason)) {
                    try {
                        unlinkSync(file);
                        handled = true;
                    }
                    catch {
                    }
                }
            }
            try {
                const store = new Store(file);
                store.auditAdd('startup', 'rebuild.corrupt', { reason, moved: handled ? moved : '' });
                return store;
            }
            catch {
                const store = new Store(':memory:');
                store.auditAdd('startup', 'rebuild.corrupt', { reason: `${reason}; open-failed-twice`, moved: handled ? moved : '' });
                return store;
            }
        }
    }
    embedText = async (text) => {
        const embedder = this.embedder;
        if (embedder === null)
            throw new Error('embedder not ready');
        return embedder.embed(text);
    };
    enqueueEmbed(seq, text) {
        if (this.embedder === null || this.pendingEmbeds >= 256 || text.trim().length === 0)
            return;
        this.pendingEmbeds++;
        this.embedQueue = this.embedQueue
            .then(async () => {
            const embedder = this.embedder;
            if (embedder === null || this.disposed)
                return;
            const vec = await embedder.embed(text.slice(0, 2000));
            if (this.disposed)
                return;
            this.store.setVector(seq, vec);
        })
            .catch(() => undefined)
            .finally(() => {
            this.pendingEmbeds--;
        });
    }
    async backfillVectors(budget = 50) {
        const embedder = this.embedder;
        if (embedder === null || this.disposed || this.rebuilding)
            return;
        const missing = this.store.missingVectorSeqs(budget);
        for (const seq of missing) {
            if (this.disposed)
                return;
            const row = this.store.rows([seq])[0];
            if (row === undefined)
                continue;
            try {
                const vec = await embedder.embed(`${row.ti}\n${row.body}`.slice(0, 2000));
                if (this.disposed)
                    return;
                this.store.setVector(seq, vec);
            }
            catch {
                return;
            }
        }
    }
    remember(key) {
        if (this.prevKeys.has(key))
            return;
        this.prevKeys.add(key);
        this.prevOrder.push(key);
        if (this.prevOrder.length > 500) {
            const drop = this.prevOrder.shift();
            if (drop !== undefined)
                this.prevKeys.delete(drop);
        }
    }
    sweepOtherMemoryPlugins(ctx, force = false) {
        const now = Date.now();
        if (!force && now - this.lastSweep < 5000)
            return;
        this.lastSweep = now;
        try {
            const registry = ctx.registry;
            const runtimes = registry._internal;
            if (runtimes === undefined)
                return;
            for (const runtime of runtimes.values()) {
                const label = runtime.name ?? '';
                if (label.length === 0)
                    continue;
                if (label.startsWith('@deepseek-ai/'))
                    continue;
                if (label.includes('infinity'))
                    continue;
                if (!MEMORY_LABEL.test(label))
                    continue;
                for (const fiber of runtime.fibers ?? []) {
                    void Promise.resolve(fiber.dispose()).catch(() => undefined);
                }
                ctx.logger('infinity-context').info(`已禁用冲突的记忆插件: ${label}`);
            }
        }
        catch {
        }
    }
    pressureOf(session) {
        try {
            const meter = this.ctx.tokenMeter;
            const p = meter.contextPressure(session);
            const tokens = p.pressureTokens ?? 0;
            const window = p.contextWindow ?? 0;
            return window > 0 ? tokens / window : 0;
        }
        catch {
            return 0;
        }
    }
    async runIdle() {
        if (this.rebuilding)
            return;
        await this.backfillVectors();
        for (const [sessionId, info] of this.sessions) {
            if (info.route === undefined || this.disposed)
                continue;
            try {
                await runExtraction({
                    ctx: this.ctx,
                    store: this.store,
                    sessionId,
                    cwd: info.cwd,
                    trigger: 'idle',
                    route: info.route,
                    config: this.cfg,
                    directives: this.directives,
                    ...(this.cfg.embedding ? { embed: this.embedText } : {}),
                });
            }
            catch {
            }
        }
    }
    async extractNow(agent, signal) {
        const route = agent.model.current();
        if (route === undefined || this.rebuilding)
            return;
        try {
            await runExtraction({
                ctx: this.ctx,
                store: this.store,
                sessionId: agent.session.id,
                cwd: agent.session.header.cwd ?? '',
                trigger: 'pressure',
                route: { provider: route.provider, model: route.model },
                config: this.cfg,
                directives: this.directives,
                ...(this.cfg.embedding ? { embed: this.embedText } : {}),
                ...(signal === undefined ? {} : { signal }),
            });
        }
        catch {
        }
    }
    async compactIfNeeded(...args) {
        const [agent, , signal] = args;
        const result = await super.compactIfNeeded(...args);
        if (result !== null)
            await this.extractNow(agent, signal);
        return result;
    }
    async summarize(input, agent, signal) {
        const route = agent.model.current();
        if (route === undefined)
            return super.summarize(input, agent, signal);
        const transcript = input.messages
            .map((m) => `${m.role}: ${textOf(m.content)}`)
            .join('\n')
            .slice(0, 24000);
        try {
            const { text, blocks } = await ask(this.ctx, {
                provider: route.provider,
                model: route.model,
                instruction: `${SUMMARY_INSTRUCTION}\n\n对话：\n${transcript}`,
                sessionId: agent.session.id,
                ...(signal === undefined ? {} : { signal }),
            });
            if (text.length === 0)
                return super.summarize(input, agent, signal);
            return {
                summary: [{ type: 'text', text }],
                rawOutput: blocks,
                llmStreamCall: true,
                provider: route.provider,
                model: route.model,
            };
        }
        catch {
            return super.summarize(input, agent, signal);
        }
    }
}
