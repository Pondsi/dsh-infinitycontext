import { allowsGlobal, applyDirectives } from './directives.js';
import { addExperience } from './experience.js';
import { addKnowledge, defeatKnowledge } from './kb.js';
import { ask } from './llm.js';
import { addEntity, addInference, defeatInference, trainWorld } from './mengdong.js';
import { visible } from './scope.js';
import { looksSensitive } from './text.js';
const INSTRUCTION = [
    '你是记忆抽取器。根据下面的对话片段，抽取可长期保留的结构化记忆。只输出 JSON，不要任何解释。',
    '输出格式：',
    '{"knowledge":[{"subject":"","statement":"","origin":"observed|inferred|hearsay","confidence":0.0,"evidence":[{"seq":0,"start":0,"end":0}]}],',
    ' "entities":[{"name":"","kind":"person|org|place|concept|tool|project|material","valence":0.0,"confidence":0.0,"reasoning":"","negations":[""],"source":"experience|hearsay|inference","size":{"chang":0,"kuan":0,"gao":0},"shape":{"halfX":0,"halfY":0,"yaw":0},"position":{"x":0,"y":0,"z":0},"region":{"cx":0,"cy":0,"cz":0,"radius":0},"validFrom":0,"validTo":0,"relations":[{"to":"","relation":"","confidence":0.0,"source":"experience"}]}],',
    ' "inferences":[{"from":"","to":"","relation":"","basis":"","reasoning":"","confidence":0.0,"evidence":[{"seq":0,"start":0,"end":0}]}],',
    ' "defeats":[{"targetSeq":0,"reason":"","confidence":0.0,"evidence":[{"seq":0,"start":0,"end":0}]}],',
    ' "directivesUsed":["指令id"],',
    ' "directives":[{"scope":"global|project","text":"规范化后的持久指令"}],',
    ' "experiences":[{"taskFamily":"","statement":"","steps":[""],"confidence":0.0,"evidence":[{"seq":0,"start":0,"end":0}]}]}',
    '规则：',
    '- evidence.seq 必须是对话片段里出现过的序号；没有依据的条目不要输出。',
    '- 推测（inferred）必须写 reasoning，且 confidence 必须小于 0.7。',
    '- 只有当新证据确实推翻已有记忆条目时，才在 defeats 里引用它的 targetSeq；不要凭空推翻。',
    '- 不要输出与对话无关的常识；不要复述原话。',
    '- 空间坐标/尺寸/时态没有依据就省略该字段，不要编造数字。',
    '- directivesUsed 填本轮对话中确实被遵循的持久指令 id（没有就填空数组）。',
    '- experiences 只在对话里出现了**可复用的做事方法**（步骤化、跨任务可用）时输出；没有就空数组。',
    '- directives 只在对话里**确有**需要长期遵守的规则/偏好时才输出（用户明确说"记住/以后/从现在起"等）；',
    '  没有就输出空数组，不要为了填而编造。scope=global 仅当明确对所有项目生效，否则 project。',
].join('\n');
function fnv1a(s) {
    let h = 0x811c9dc5;
    for (let i = 0; i < s.length; i++) {
        h ^= s.charCodeAt(i);
        h = Math.imul(h, 0x01000193) >>> 0;
    }
    return h.toString(16);
}
function parseJson(text) {
    const start = text.indexOf('{');
    const end = text.lastIndexOf('}');
    if (start < 0 || end <= start)
        return null;
    try {
        const parsed = JSON.parse(text.slice(start, end + 1));
        return parsed !== null && typeof parsed === 'object' ? parsed : null;
    }
    catch {
        return null;
    }
}
function list(v) {
    if (!Array.isArray(v))
        return [];
    return v.filter((x) => x !== null && typeof x === 'object');
}
function strList(v) {
    if (!Array.isArray(v))
        return [];
    const out = [];
    for (const x of v) {
        const s = typeof x === 'string' ? x.trim() : str(x?.text);
        if (s.length > 0)
            out.push(s);
    }
    return out;
}
function str(v) {
    return typeof v === 'string' ? v.trim() : '';
}
function num(v, fallback) {
    return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
}
function evidenceOf(raw, valid) {
    const out = [];
    for (const e of list(raw)) {
        const seq = e.seq;
        if (typeof seq !== 'number' || !valid.has(seq))
            continue;
        out.push({ seq, start: num(e.start, 0), end: num(e.end, 0) });
    }
    return out;
}
function layerOf(text) {
    return looksSensitive(text) ? 'private' : 'shared';
}
function transcriptOf(rows) {
    return rows
        .map((r) => `[${r.seq}] ${String(r.meta.role ?? '')}: ${r.body}`)
        .join('\n')
        .slice(0, 24000);
}
export async function runExtraction(o) {
    const { store, config } = o;
    const mark = store.markGet(o.sessionId);
    const rows = store.messagesSince(o.sessionId, mark.lastSeq);
    if (rows.length === 0)
        return { scanned: 0, accepted: 0, rejected: 0, lastSeq: mark.lastSeq, seqs: [], directivesUsed: [], directives: [] };
    const chars = rows.reduce((n, r) => n + r.body.length, 0);
    if (o.trigger === 'idle') {
        const enough = rows.length >= config.extractMinEvents || chars >= config.extractMinChars;
        const cooled = Date.now() - mark.lastTs >= config.extractMinIntervalMs;
        if (!enough || !cooled)
            return { scanned: rows.length, accepted: 0, rejected: 0, lastSeq: mark.lastSeq, seqs: [], directivesUsed: [], directives: [] };
    }
    const valid = new Set(rows.map((r) => r.seq));
    const scope = { sessionId: o.sessionId, cwd: o.cwd };
    const known = store.recentKnowledge(scope, 20);
    const knownText = known.length === 0 ? '（无）' : known.map((r) => `[seq=${r.seq}] ${r.ti}`).join('\n');
    const { text } = await ask(o.ctx, {
        provider: o.route.provider,
        model: o.route.model,
        instruction: `${INSTRUCTION}\n\n已有记忆条目（推翻时用 targetSeq 引用）：\n${knownText}\n\n对话片段：\n${transcriptOf(rows)}`,
        sessionId: o.sessionId,
        ...(o.signal === undefined ? {} : { signal: o.signal }),
    });
    const data = parseJson(text);
    let accepted = 0;
    let rejected = 0;
    const seqs = [];
    const note = (id) => {
        const row = store.rowById(id);
        if (row !== undefined)
            seqs.push(row.seq);
    };
    const now = Date.now();
    if (data === null) {
        rejected = 1;
    }
    else {
        for (const raw of list(data.knowledge)) {
            const evidence = evidenceOf(raw.evidence, valid);
            const subject = str(raw.subject);
            const statement = str(raw.statement);
            if (evidence.length === 0 || subject.length === 0 || statement.length === 0) {
                rejected++;
                continue;
            }
            const originRaw = str(raw.origin);
            const origin = originRaw === 'inferred' || originRaw === 'hearsay' ? originRaw : 'observed';
            addKnowledge(store, {
                id: `kb:${o.sessionId}:${fnv1a(`${subject}|${statement}`)}`,
                sessionId: o.sessionId,
                cwd: o.cwd,
                ts: now,
                subject,
                statement,
                origin,
                confidence: num(raw.confidence, 0.5),
                evidence,
                layer: layerOf(`${subject} ${statement}`),
            }, config.autoConfidenceCap);
            note(`kb:${o.sessionId}:${fnv1a(`${subject}|${statement}`)}`);
            accepted++;
        }
        for (const raw of list(data.entities)) {
            const name = str(raw.name);
            const reasoning = str(raw.reasoning);
            if (name.length === 0 || reasoning.length === 0) {
                rejected++;
                continue;
            }
            const negations = strList(raw.negations);
            addEntity(store, {
                id: `md:e:${o.sessionId}:${fnv1a(name)}`,
                sessionId: o.sessionId,
                cwd: o.cwd,
                ts: now,
                name,
                kind: str(raw.kind) || 'concept',
                ...(raw.size === undefined ? {} : { size: raw.size }),
                ...(raw.shape === undefined ? {} : { shape: raw.shape }),
                ...(raw.position === undefined ? {} : { position: raw.position }),
                ...(raw.region === undefined ? {} : { region: raw.region }),
                ...(typeof raw.validFrom === 'number' ? { validFrom: raw.validFrom } : {}),
                ...(typeof raw.validTo === 'number' ? { validTo: raw.validTo } : {}),
                ...(raw.source === 'hearsay' || raw.source === 'inference' ? { source: raw.source } : {}),
                ...(Array.isArray(raw.relations) ? { relations: raw.relations } : {}),
                ...(typeof raw.valence === 'number' ? { valence: raw.valence } : {}),
                confidence: num(raw.confidence, 0.5),
                reasoning,
                negations,
                layer: layerOf(`${name} ${reasoning}`),
            }, config.autoConfidenceCap);
            note(`md:e:${o.sessionId}:${fnv1a(name)}`);
            accepted++;
        }
        for (const raw of list(data.inferences)) {
            const evidence = evidenceOf(raw.evidence, valid);
            const from = str(raw.from);
            const to = str(raw.to);
            const relation = str(raw.relation);
            const reasoning = str(raw.reasoning);
            if (evidence.length === 0 || from.length === 0 || to.length === 0 || relation.length === 0 || reasoning.length === 0) {
                rejected++;
                continue;
            }
            const result = addInference(store, {
                sessionId: o.sessionId,
                cwd: o.cwd,
                ts: now,
                from,
                to,
                relation,
                basis: str(raw.basis),
                reasoning,
                confidence: Math.min(num(raw.confidence, 0.4), 0.69),
                evidence,
                layer: layerOf(`${from} ${to} ${reasoning}`),
            }, config.autoConfidenceCap);
            if (result === null)
                rejected++;
            else {
                note(result.id);
                accepted++;
            }
        }
        for (const raw of list(data.defeats)) {
            const targetSeq = typeof raw.targetSeq === 'number' ? raw.targetSeq : -1;
            const evidence = evidenceOf(raw.evidence, valid);
            const reason = str(raw.reason);
            if (targetSeq < 0 || evidence.length === 0 || reason.length === 0) {
                rejected++;
                continue;
            }
            const target = store.rows([targetSeq])[0];
            if (target === undefined || (target.kind !== 'kb' && target.kind !== 'mengdong')) {
                rejected++;
                continue;
            }
            if (!visible(target, scope, store.grantHas(o.sessionId, target.sessionId))) {
                rejected++;
                continue;
            }
            const confidence = num(raw.confidence, 0.5);
            const done = target.kind === 'kb'
                ? defeatKnowledge(store, target.id, { reason, confidence, evidence }, o.sessionId, config.autoConfidenceCap)
                : defeatInference(store, target.id, reason, confidence, evidence, o.sessionId, config.autoConfidenceCap);
            if (done)
                accepted++;
            else
                rejected++;
        }
    }
    for (const raw of data === null ? [] : list(data.experiences)) {
        const evidence = evidenceOf(raw.evidence, valid);
        const taskFamily = str(raw.taskFamily);
        const statement = str(raw.statement);
        const steps = strList(raw.steps);
        if (evidence.length === 0 || taskFamily.length === 0 || statement.length === 0) {
            rejected++;
            continue;
        }
        addExperience(store, {
            id: `exp:${o.sessionId}:${fnv1a(`${taskFamily}|${statement}`)}`,
            sessionId: o.sessionId,
            cwd: o.cwd,
            ts: now,
            taskFamily,
            statement,
            steps,
            basis: evidence,
            confidence: num(raw.confidence, 0.5),
            layer: layerOf(`${taskFamily} ${statement}`),
        }, config.autoConfidenceCap);
        note(`exp:${o.sessionId}:${fnv1a(`${taskFamily}|${statement}`)}`);
        accepted++;
    }
    const directivesUsed = data === null ? [] : list(data.directivesUsed).map((d) => str(d.id ?? d)).filter((d) => d.length > 0);
    const globalOk = rows.some((r) => allowsGlobal(r.body));
    const directives = data === null
        ? []
        : list(data.directives)
            .map((d) => ({ scope: (str(d.scope) === 'global' && globalOk ? 'global' : 'project'), text: str(d.text) }))
            .filter((d) => d.text.length > 0);
    if (o.directives !== undefined && (directives.length > 0 || directivesUsed.length > 0)) {
        const applied = applyDirectives(o.directives, o.cwd, directives, directivesUsed);
        store.auditAdd(o.sessionId, 'directive.apply', {
            added: applied.added,
            evicted: applied.evicted,
            skipped: applied.skipped,
            used: directivesUsed.length,
        });
    }
    const lastSeq = Math.max(...rows.map((r) => r.seq));
    store.markSet(o.sessionId, { lastSeq, lastTs: now, count: mark.count + 1, lastChars: chars });
    store.auditAdd(o.sessionId, 'extract.run', { trigger: o.trigger, scanned: rows.length, accepted, rejected });
    if (accepted > 0) {
        if (o.embed !== undefined) {
            for (const seq of seqs) {
                const row = store.rows([seq])[0];
                if (row === undefined)
                    continue;
                try {
                    store.setVector(seq, await o.embed(`${row.ti}\n${row.body}`.slice(0, 2000)));
                }
                catch {
                }
            }
        }
        try {
            const report = trainWorld(store, scope, { limit: 500, epochs: 10 });
            if (report.triples > 0)
                store.auditAdd(o.sessionId, 'transe.train', { ...report });
        }
        catch {
        }
    }
    return { scanned: rows.length, accepted, rejected, lastSeq, seqs, directivesUsed, directives };
}
