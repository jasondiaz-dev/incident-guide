// Types for the parts of check-cloudflare.mjs that TypeScript imports: the copies of the Worker's
// query builders, safePath and requestPath, which src/worker/signals/queries.test.ts compares with the originals.

export type Features = { datetimeMinute: boolean; scriptVersion: boolean; coloCode: boolean; wallTime: boolean; sampleInterval: boolean };
export type Window = { worker: string; from: string; to: string };

export const MINUTE: number;
export const FULL_FEATURES: Features;
export const REDUCED_FEATURES: Features;

export function seriesQuery(features: Features): string;
export function scopeQuery(features: Features): string;
export function seriesBody(window: Window): object;
export function pathsBody(window: Window): object;
export function statusesBody(window: Window): object;
export function exceptionsBody(window: Window): object;
export function safePath(value: unknown): string | undefined;
export function requestPath(value: unknown): string | undefined;
