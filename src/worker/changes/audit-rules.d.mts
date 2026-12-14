// Types for audit-rules.mjs: the rules for Cloudflare audit entries that cloudflare.ts and
// scripts/record-cloudflare.mjs share.

/** The parts of an audit entry the rules read. */
type AuditFields = { action?: { description?: unknown; time?: string }; raw?: { uri?: unknown } } | null | undefined;

export const NOT_A_CHANGE: RegExp;
export const TAIL_SESSION: RegExp;
export const SCRIPT_SETTINGS: RegExp;
export const DEPLOY_SETTINGS_MS: number;
export const SETTINGS_PATCH: RegExp;
export const ACCOUNT_SCOPES: readonly string[];

export function auditPath(uri: unknown): string;
export function notAChange(entry: AuditFields): boolean;
export function deploySettings(entry: AuditFields, deployed: readonly number[]): boolean;
export function shortIds(ids: readonly string[]): string[];
