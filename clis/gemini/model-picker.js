import { evaluateOnce } from '@jackwener/opencli/browser/utils';

// Discovery, selection and verification must agree on one round-trippable id.
export const MODEL_ID = /^(?:auto|\d+(?:\.\d+)?-[a-z]+(?:-[a-z]+)*)$/;
export const THINKING_LEVELS = {
    low: ['low'], medium: ['medium'], high: ['high'],
    standard: ['standard', '标准', '標準'],
    extended: ['extended', '扩展', '擴展', '拡張'],
};

export const MODEL_PARSER = `
      /**
       * Best-effort extraction of a canonical model id from display text.
       * Handles patterns like "3.1 flash-lite", "3.5 flash", "3.1 pro",
       * "2.5-flash-thinking", "gemini 3.0 pro experimental", and entries with
       * trailing Chinese descriptions (e.g. "3.1 Flash-Lite 极速回答").
       */
      const canonicalModelId = (raw) => {
        const text = normalize(raw);
        if (!text) return '';

        // Remove leading decorative characters (e.g. checkmark icons).
        const cleaned = text.replace(/^[^a-z0-9]+/i, '').trim();

        // Known model-version patterns: "X.Y variant" or "X.Y-variant".
        const versionRe = /^((?:gemini[\\s-]*)?(\\d+(?:\\.\\d+)?)(?:[\\s-]+(flash|pro|lite|ultra|nano|thinking|experimental))(?:[\\s-]*(flash|pro|lite|ultra|nano|thinking|experimental))?)/i;
        const match = cleaned.match(versionRe);
        if (match) {
          const version = match[2];
          let variant = (match[3] || '').toLowerCase();
          const extra = (match[4] || '').toLowerCase();
          if (extra) variant = variant + '-' + extra;
          return version + '-' + variant;
        }

        // Fallback: if the text contains a version number and a known keyword.
        const fallbackRe = /(\\d+(?:\\.\\d+)?)\\s*(flash|pro|lite|ultra|nano|thinking|experimental)/i;
        const fallbackMatch = cleaned.match(fallbackRe);
        if (fallbackMatch) {
          return fallbackMatch[1] + '-' + fallbackMatch[2].toLowerCase();
        }

        if (/^auto(?:$|\\s|adapts\\b)/i.test(cleaned)) return 'auto';
        // Sublabels may be concatenated directly to the descriptive row title.
        const codename = cleaned.match(/(\\d+(?:\\.\\d+)?)[\\s-]+([a-z]+)$/i);
        if (codename) return codename[1] + '-' + codename[2];
        return '';
      };
`;

// The caller has opened the picker. Close any remaining menu even on a failed
// read, without hiding the original failure if the tab disappears during cleanup.
export async function withOpenModelMenu(page, operation) {
    const dismiss = async () => evaluateOnce(page, `(() => {
        const menus = document.querySelectorAll('[role="menu"], [role="listbox"], gem-menu, gem-menu-item');
        if (Array.from(menus).some(menu => !menu.closest('[hidden], [aria-hidden="true"]') && menu.getBoundingClientRect().width > 0)) {
            document.body.click();
        }
    })()`);
    let result;
    try {
        result = await operation();
    } catch (error) {
        await dismiss().catch(() => {});
        throw error;
    }
    await dismiss();
    return result;
}
