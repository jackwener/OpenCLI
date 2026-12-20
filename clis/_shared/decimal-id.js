// Also runs inside the page. Keep the numeric source before the bridge
// serializes a rounded ID. Older engines without reviver context fail closed.
export function preserveLargeId(key, value, context) {
    if (typeof value !== 'number' || Number.isSafeInteger(value) || !/(?:^|_)id$/.test(key)) return value;
    return /^[1-9]\d*$/.test(context?.source) ? context.source : null;
}

export function decimalId(value) {
    if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) return String(value);
    if (typeof value === 'string' && /^[1-9]\d*$/.test(value.trim())) return value.trim();
    return '';
}
