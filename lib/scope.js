export function normalizeCwd(cwd) {
    return cwd.trim().replace(/[\\/]+$/, '');
}
export function visible(r, ctx, granted) {
    if (r.kind === 'message')
        return normalizeCwd(r.cwd) === normalizeCwd(ctx.cwd);
    if (r.layer === 'shared')
        return true;
    return r.sessionId === ctx.sessionId || granted;
}
export function isSelf(r, ctx) {
    return r.sessionId === ctx.sessionId;
}
export const SCOPE_SQL = "((r.kind = 'message' AND r.cwd = ?) OR (r.kind <> 'message' AND (r.layer = 'shared' OR r.session_id = ? OR EXISTS (SELECT 1 FROM grants g WHERE g.grantee = ? AND g.owner = r.session_id))))";
