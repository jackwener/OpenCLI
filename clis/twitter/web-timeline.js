export const HIDDEN_WINDOW_HINT = 'If the OpenCLI window is minimized or fully covered, Chrome may not render x.com. Make it visible and retry.';

/**
 * Timeline instructions of a captured response, or null when it carries none.
 * The 2026 web client renamed its operations and their root fields, so the
 * list is found by shape instead of by path.
 */
export function timelineInstructions(payload, depth = 0) {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload) || depth > 8) return null;
    if (Array.isArray(payload.instructions)) return payload.instructions;
    for (const value of Object.values(payload)) {
        const found = timelineInstructions(value, depth + 1);
        if (found) return found;
    }
    return null;
}

/** Instruction kind: `type` in the previous client, `__typename` in the 2026 one. */
export const instructionType = instruction => instruction?.type ?? instruction?.__typename;

/** One entry with the camelCase and snake_case spellings of both clients resolved. */
export function timelineEntry(entry) {
    const content = entry?.content;
    return {
        id: entry?.entryId ?? entry?.entry_id ?? '',
        cursorType: content?.cursorType ?? content?.cursor_type ?? null,
        cursor: content?.value ?? content?.itemContent?.value ?? null,
        item: content?.itemContent ?? null,
        items: Array.isArray(content?.items) ? content.items : [],
    };
}
