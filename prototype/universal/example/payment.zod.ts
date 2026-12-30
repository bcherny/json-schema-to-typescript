// Generated from a JSON Schema

import {z} from 'zod'

export const Card = z.strictObject({
  kind: z.literal(["card"]),
  number: z.string().regex(new RegExp("^[0-9]{16}$", 'u')),
}).refine(v => !isObject(v) || ["kind", "number"].every(k => Object.hasOwn(v, k)))
export type Card = z.infer<typeof Card>

export const Bank = z.strictObject({
  kind: z.literal(["bank"]),
  iban: z.string(),
}).refine(v => !isObject(v) || ["kind", "iban"].every(k => Object.hasOwn(v, k)))
export type Bank = z.infer<typeof Bank>

export const Card2 = z.strictObject({
  kind: z.literal(["card"]),
  number: z.string().regex(new RegExp("^[0-9]{16}$", 'u')),
}).refine(v => !isObject(v) || ["kind", "number"].every(k => Object.hasOwn(v, k)))
export type Card2 = z.infer<typeof Card2>

export const Bank2 = z.strictObject({
  kind: z.literal(["bank"]),
  iban: z.string(),
}).refine(v => !isObject(v) || ["kind", "iban"].every(k => Object.hasOwn(v, k)))
export type Bank2 = z.infer<typeof Bank2>

export const Payment: z.ZodType = z.strictObject({
  amount: z.number().refine(Number.isInteger, 'must be an integer').gte(1),
  currency: z.enum(["usd", "eur"]).optional(),
  note: z.union([z.null(), z.string().refine(v => length(v) <= 10, 'must have at most 10 characters')]).optional(),
  tags: z.array(z.string()).refine(v => !Array.isArray(v) || v.every((w, i) => !v.slice(0, i).some(_ => same(_, w)))).optional(),
  method: z.union([Card2, Bank2, z.string().regex(new RegExp("^tok_", 'u'))]).refine(v => count([Card, Bank, z.string().regex(new RegExp("^tok_", 'u'))], v) === 1),
  meta: z.record(z.string(), z.unknown()).refine(v => !isObject(v) || Object.entries(v).every(([k, w]) => (!new RegExp("^x-", 'u').test(k) || fits(z.string(), w)) && (new RegExp("^x-", 'u').test(k) || fits(z.number(), w)))).optional(),
  refund: z.lazy(() => Payment).optional(),
}).refine(v => !isObject(v) || ["amount", "method"].every(k => Object.hasOwn(v, k)))
export type Payment = z.infer<typeof Payment>

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const fits = (schema: z.ZodType, v: unknown) => schema.safeParse(v).success
const count = (schemas: z.ZodType[], v: unknown) => schemas.filter(_ => fits(_, v)).length
const same = (a: unknown, b: unknown): boolean =>
  a === b ||
  (Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((_, i) => same(_, b[i]))) ||
  (isObject(a) && isObject(b) && Object.keys(a).length === Object.keys(b).length && Object.keys(a).every(_ => Object.hasOwn(b, _) && same(a[_], b[_])))
const length = (v: string) => [...v].length
/** (0.3 is a multiple of 0.1, whatever 0.3 / 0.1 says) */
const isMultiple = (v: number, of: number) => Math.abs(v / of - Math.round(v / of)) < 1e-9 * Math.max(1, Math.abs(v / of))
