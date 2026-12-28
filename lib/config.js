import z from '@deepseek-ai/schemastery';
export const Config = z.object({
    contextPercent: z.number().min(10).max(100).default(80),
    dataDir: z.string().default(''),
    injectK: z.number().min(1).max(64).default(12),
    injectChars: z.number().min(200).max(8000).default(1600),
    hotMax: z.number().min(20).max(5000).default(200),
    extractMinEvents: z.number().min(1).default(20),
    extractMinChars: z.number().min(100).default(4000),
    extractMinIntervalMs: z.number().min(0).default(600000),
    autoConfidenceCap: z.number().min(0.5).max(1).default(0.85),
    embedding: z.boolean().default(true),
    modelDir: z.string().default(''),
    forgetConfidence: z.number().min(0).max(1).default(0.85),
});
