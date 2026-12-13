// Types for audit-rules.mjs: the rules for Cloudflare audit entries that cloudflare.ts and
// scripts/record-cloudflare.mjs share.

export const NOT_A_CHANGE: RegExp;
export const TAIL_SESSION: RegExp;
export const SCRIPT_SETTINGS: RegExp;
export const DEPLOY_SETTINGS_MS: number;

export function auditPath(uri: unknown): string;
export function notAChange(entry: { action?: { description?: unknown }; raw?: { uri?: unknown } } | null | undefined): boolean;
export function shortIds(ids: readonly string[]): string[];
