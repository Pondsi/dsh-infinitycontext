import { renameSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import BasicCompactionEngine from '@deepseek-ai/dsh-compaction-basic';
import { createUserMessage } from '@deepseek-ai/dsh-llm';
import { Config as ConfigSchema } from './config.js';
import { MARKER, OWN_SOURCE_KIND, eventToRecord } from './derive.js';
import { runExtraction } from './extract.js';
import { ITEM_LEGEND, renderBlock, selectForInjection } from './inject.js';
import { ask } from './llm.js';
import { recall } from './recall.js';
import { rebuildFromRaw, rebuildRawFromSessions } from './rebuild.js';
import { DirectiveStore, fnv1a, looksLikeDirective, projectKey } from './directives.js';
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
const DIRECTIVE_PROMPT = [
    '判断下面这条用户消息是否是一条“持久指令”（要求以后长期遵守的规则或偏好），并把它规范成一句指令。',
    '只输出 JSON：{"isDirective":true|false,"scope":"global|project","text":"规范化后的指令"}',
    '规则：',
    '- 只有明确要求长期生效（以后/记住/从现在起/默认/每次都）才算；一次性请求不算。',
    '- scope=global 仅当用户明确表示对所有项目或所有会话生效；否则一律 project。',
    '- 无法判断时用 project，不要追问用户。',
    '- text 用一句中文，不超过 80 字，不要解释。',
].join('\n');
const STRONG_TRIGGER = /(记住|記住|以后|以後|从现在起|從現在起|从今以后|remember\s+(this|that)|from\s+now\s+on|for\s+future)/i;
const MEMORY_LABEL = /(memory|memories|recall|knowledge[-_ ]?base)/i;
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
    pendingDirectives = [];
    embedder = null;
    embedQueue = Promise.resolve();
    pendingEmbeds = 0;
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
        this.store = new Store(path.join(dir, 'memory.db'));
        this.directives = new DirectiveStore(dir);
        if (cfg.embedding) {
            void Embedder.create(cfg.modelDir.length > 0 ? cfg.modelDir : undefined).then((e) => {
                this.embedder = e;
            });
        }
        ctx.on('session/event', (session, event) => {
            const sessionId = session.id;
            const cwd = session.header.cwd ?? '';
            const prev = this.sessions.get(sessionId);
            this.sessions.set(sessionId, { cwd, ...(prev?.route === undefined ? {} : { route: prev.route }) });
            const rec = eventToRecord(sessionId, cwd, event);
            if (rec !== null) {
                this.enqueueEmbed(this.store.append(rec), rec.body);
                if (rec.meta?.role === 'user' && looksLikeDirective(rec.body)) {
                    this.pendingDirectives.push({ sessionId, cwd, text: rec.body });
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
                }
                this.sweepOtherMemoryPlugins(ctx);
                const incoming = Array.isArray(payload.messages) ? payload.messages : [];
                for (const m of incoming) {
                    if (m === undefined || m === null || m.role !== 'user')
                        continue;
                    const t = textOf(m.content).trim();
                    if (t.length === 0 || !looksLikeDirective(t))
                        continue;
                    if (!this.pendingDirectives.some((p) => p.text === t)) {
                        this.pendingDirectives.push({ sessionId, cwd, text: t });
                    }
                }
                const injected = await this.buildInjection(sessionId, cwd, incoming, agent.session);
                if (injected !== null)
                    return { ...decision, messages: [injected, ...decision.messages] };
            }
            catch {
            }
            return decision;
        }, { prepend: true });
        registerTools(ctx, { store: this.store, forgetConfidence: cfg.forgetConfidence, extractConfig: cfg });
        void this.autoMaintain();
        this.sweepOtherMemoryPlugins(ctx, true);
        const settings = ctx.get?.('settings');
        settings?.configure?.({ auto: true }, ctx.fiber);
        const timer = setInterval(() => {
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
        const cards = recall(this.store, {
            query,
            ctx: scope,
            limit: 40,
            perChannel: 20,
            ...(vec === undefined ? {} : { vec }),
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
    async flushDirectives(agent, cwd) {
        if (this.pendingDirectives.length === 0)
            return;
        const route = agent.model.current();
        if (route === undefined) {
            this.store.auditAdd(String(agent.session.id), 'directive.skip', { reason: 'no-route', pending: this.pendingDirectives.length });
            return;
        }
        const batch = this.pendingDirectives.splice(0, this.pendingDirectives.length);
        for (const item of batch) {
            try {
                const { text } = await ask(this.ctx, {
                    provider: route.provider,
                    model: route.model,
                    instruction: `${DIRECTIVE_PROMPT}\n\n用户消息：\n${item.text.slice(0, 2000)}`,
                    sessionId: agent.session.id,
                });
                const start = text.indexOf('{');
                const end = text.lastIndexOf('}');
                if (start < 0 || end <= start) {
                    this.store.auditAdd(item.sessionId, 'directive.skip', { reason: 'no-json' });
                    continue;
                }
                const parsed = JSON.parse(text.slice(start, end + 1));
                const strong = STRONG_TRIGGER.test(item.text);
                const modelText = typeof parsed.text === 'string' ? parsed.text.trim() : '';
                if (parsed.isDirective !== true && !strong) {
                    this.store.auditAdd(item.sessionId, 'directive.skip', { reason: 'model-rejected' });
                    continue;
                }
                const directiveText = modelText.length > 0 ? modelText : item.text.replace(/\s+/g, ' ').trim().slice(0, 80);
                if (directiveText.length === 0)
                    continue;
                const scope = parsed.scope === 'global' && strong ? 'global' : 'project';
                const key = scope === 'global' ? '' : projectKey(item.cwd);
                const result = this.directives.add(scope, key, directiveText);
                this.store.auditAdd(item.sessionId, 'directive.add', { scope, id: result.id, evicted: result.evicted, strong });
            }
            catch {
            }
        }
    }
    async autoMaintain() {
        try {
            const integrity = this.store.integrityOk();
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
            }
            if (this.store.count() === 0) {
                const query = this.ctx.get?.('sessionQuery');
                if (query !== undefined) {
                    const raw = await rebuildRawFromSessions(this.store, query);
                    this.store.auditAdd('startup', 'rebuild.raw', { ...raw });
                }
            }
            const kinds = new Map(this.store.countByKind().map((k) => [k.kind, k.n]));
            const raw = kinds.get('message') ?? 0;
            const derived = (kinds.get('kb') ?? 0) + (kinds.get('mengdong') ?? 0);
            const extractedBefore = this.store.auditCounts(0).some((a) => a.action === 'extract.run');
            if (raw > 0 && derived === 0 && extractedBefore) {
                const route = [...this.sessions.values()].find((x) => x.route !== undefined)?.route;
                if (route === undefined)
                    return;
                const report = await rebuildFromRaw(this.store, this.ctx, route, this.cfg, () => '');
                this.store.auditAdd('startup', 'rebuild.done', { ...report });
            }
        }
        catch {
        }
    }
    enqueueEmbed(seq, text) {
        if (this.embedder === null || this.pendingEmbeds >= 256 || text.trim().length === 0)
            return;
        this.pendingEmbeds++;
        this.embedQueue = this.embedQueue
            .then(async () => {
            const embedder = this.embedder;
            if (embedder === null)
                return;
            this.store.setVector(seq, await embedder.embed(text.slice(0, 2000)));
        })
            .catch(() => undefined)
            .finally(() => {
            this.pendingEmbeds--;
        });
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
        for (const [sessionId, info] of this.sessions) {
            if (info.route === undefined)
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
                });
            }
            catch {
            }
        }
    }
    async extractNow(agent, signal) {
        const route = agent.model.current();
        if (route === undefined)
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
                ...(signal === undefined ? {} : { signal }),
            });
        }
        catch {
        }
    }
    async compactIfNeeded(...args) {
        const [agent, , signal] = args;
        await this.extractNow(agent, signal);
        return super.compactIfNeeded(...args);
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
