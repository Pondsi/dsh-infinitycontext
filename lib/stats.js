const DAY = 86_400_000;
export function memoryStats(store, days = 7) {
    const since = Date.now() - days * DAY;
    const byKind = {};
    let records = 0;
    for (const row of store.countByKind()) {
        byKind[row.kind] = row.n;
        records += row.n;
    }
    const coverage = store.vectorCoverage();
    const uses = store.usesSummary();
    const extract = store.auditExtractTotals(since);
    return {
        window: { days, generatedAt: Date.now() },
        storage: { sizeBytes: store.sizeBytes(), records, byKind, addedInWindow: store.countSince(since) },
        recall: {
            vectorCoverage: coverage.records === 0 ? 0 : coverage.vectors / coverage.records,
            citations: uses.total,
            citedRecords: uses.touched,
        },
        extraction: extract,
        privacy: { privateRecords: store.privateCount(), grants: store.grantCount() },
    };
}
