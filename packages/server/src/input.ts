/**
 * Small readers for untrusted JSON. Each throws `invalid_request` naming the offending field,
 * so handlers never pass unchecked values further in.
 */
import { ApiError } from './errors.ts';

export type JsonObject = Record<string, unknown>;

function invalid(message: string): ApiError {
  return new ApiError('invalid_request', message);
}

export function expectObject(value: unknown, what = 'request body'): JsonObject {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw invalid(`${what} must be a JSON object`);
  }
  return value as JsonObject;
}

/** Rejects fields the endpoint does not define, so typos fail loudly instead of being ignored. */
export function expectOnlyKeys(object: JsonObject, allowed: readonly string[], what = 'request body'): void {
  for (const key of Object.keys(object)) {
    if (!allowed.includes(key)) throw invalid(`${what} has an unknown field "${key}"`);
  }
}

export interface StringRule {
  /** Length limits in UTF-16 code units, checked after trimming when `trim` is set. */
  min?: number;
  max?: number;
  trim?: boolean;
}

export function readString(object: JsonObject, key: string, rule: StringRule = {}): string {
  const value = readOptionalString(object, key, rule);
  if (value === undefined) throw invalid(`"${key}" is required`);
  return value;
}

export function readOptionalString(object: JsonObject, key: string, rule: StringRule = {}): string | undefined {
  const raw = object[key];
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string') throw invalid(`"${key}" must be a string`);
  const value = rule.trim ? raw.trim() : raw;
  if (value.length < (rule.min ?? 0)) {
    throw invalid(rule.min === 1 ? `"${key}" must not be empty` : `"${key}" must be at least ${rule.min} characters`);
  }
  if (rule.max !== undefined && value.length > rule.max) throw invalid(`"${key}" must be at most ${rule.max} characters`);
  return value;
}

export interface IntegerRule {
  min?: number;
  max?: number;
}

export function readInteger(object: JsonObject, key: string, rule: IntegerRule = {}): number {
  const value = readOptionalInteger(object, key, rule);
  if (value === undefined || value === null) throw invalid(`"${key}" is required`);
  return value;
}

/** Returns `null` only when the field is present and explicitly null. */
export function readOptionalInteger(object: JsonObject, key: string, rule: IntegerRule = {}): number | null | undefined {
  const raw = object[key];
  if (raw === undefined) return undefined;
  if (raw === null) return null;
  if (typeof raw !== 'number' || !Number.isSafeInteger(raw)) throw invalid(`"${key}" must be an integer`);
  if (rule.min !== undefined && raw < rule.min) throw invalid(`"${key}" must be at least ${rule.min}`);
  if (rule.max !== undefined && raw > rule.max) throw invalid(`"${key}" must be at most ${rule.max}`);
  return raw;
}

export function readEnum<T extends string>(object: JsonObject, key: string, values: readonly T[]): T {
  const raw = object[key];
  if (typeof raw !== 'string' || !values.includes(raw as T)) {
    throw invalid(`"${key}" must be one of: ${values.join(', ')}`);
  }
  return raw as T;
}
