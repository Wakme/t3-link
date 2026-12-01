import * as z from "zod/v4";
export const jsonValueSchema = z.lazy(() => z.union([
    z.null(),
    z.boolean(),
    z.number(),
    z.string(),
    z.array(jsonValueSchema),
    z.record(z.string(), jsonValueSchema),
]));
// SAFETY: Runtime JSON objects are a subset of the mutable host dictionary type.
export const jsonObjectSchema = z.record(z.string(), jsonValueSchema);
export function isErrorValue(value) {
    return value instanceof Error;
}
export function isJsonValue(value) {
    return jsonValueSchema.safeParse(value).success;
}
export function isJsonObject(value) {
    return jsonObjectSchema.safeParse(value).success;
}
export function isJsonString(value) {
    return z.string().safeParse(value).success;
}
export function isJsonNumber(value) {
    return z.number().safeParse(value).success;
}
/** Any JavaScript number, including the NaN and ±Infinity values that `isJsonNumber` rejects. */
export function isNumberValue(value) {
    return isJsonNumber(value) || Number.isNaN(value) || value === Infinity || value === -Infinity;
}
export function isJsonBoolean(value) {
    return z.boolean().safeParse(value).success;
}
export function isBigintValue(value) {
    return z.bigint().safeParse(value).success;
}
export function isSymbolValue(value) {
    return z.symbol().safeParse(value).success;
}
export function isFunctionValue(value) {
    return z.function().safeParse(value).success;
}
/** Same labels as `typeof`, for log and error text after a value has been classified. */
export function jsonKind(value) {
    if (value === undefined)
        return "undefined";
    if (isJsonString(value))
        return "string";
    if (isNumberValue(value))
        return "number";
    if (isJsonBoolean(value))
        return "boolean";
    if (isBigintValue(value))
        return "bigint";
    if (isSymbolValue(value))
        return "symbol";
    if (isFunctionValue(value))
        return "function";
    return "object";
}
export function isObjectValue(value) {
    return value !== null && value !== undefined && Object(value) === value && !z.function().safeParse(value).success;
}
export function parseJsonValue(value) {
    return jsonValueSchema.parse(JSON.parse(value));
}
export function optionalFields(value) {
    if (value === undefined)
        return {};
    return value;
}
export function optionalField(key, value) {
    const result = {};
    if (value !== undefined)
        result[key] = value;
    return result;
}
export function jsonObject(value, label) {
    const parsed = jsonObjectSchema.safeParse(value);
    if (!parsed.success)
        throw new TypeError(`${label} must be a JSON object.`);
    return parsed.data;
}
