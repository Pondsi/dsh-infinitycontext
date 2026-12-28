import { BlockAssembler, LlmError } from '@deepseek-ai/dsh-llm';
export async function ask(ctx, o) {
    const assembler = new BlockAssembler();
    const messages = [{ role: 'user', content: [{ type: 'text', text: o.instruction }] }];
    const options = {
        provider: o.provider,
        model: o.model,
        messages,
        ...(o.maxTokens === undefined ? {} : { maxTokens: o.maxTokens }),
        ...(o.sessionId === undefined ? {} : { sessionId: o.sessionId }),
        ...(o.signal === undefined ? {} : { signal: o.signal }),
    };
    for await (const chunk of ctx.llm.stream(options))
        assembler.push(chunk);
    const finish = assembler.finish;
    if (finish.kind === 'error' || finish.kind === 'aborted')
        throw LlmError.fromFailure(finish.failure);
    const blocks = assembler.blocks();
    const text = blocks
        .filter((b) => b.type === 'text')
        .map((b) => b.text)
        .join('\n')
        .trim();
    return { text, blocks };
}
