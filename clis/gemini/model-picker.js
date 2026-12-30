// Discovery, selection and verification must agree on one round-trippable id.
const VERSIONLESS_MODEL_IDS = ['helium', 'neon', 'carbon'];
export const MODEL_ID = new RegExp(String.raw`^(?:auto|${VERSIONLESS_MODEL_IDS.join('|')}|\d+(?:\.\d+)?-[a-z]+(?:-[a-z]+)*)$`);
export const THINKING_LEVELS = {
    low: ['low'], medium: ['medium'], high: ['high'],
    standard: ['standard', '标准', '標準'],
    extended: ['extended', '扩展', '擴展', '拡張'],
};

const MODEL_PARSER = `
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
      const modelIdForRow = row => {
        const sublabel = normalize(row?.querySelector('.sublabel')?.textContent);
        return canonicalModelId(row?.textContent) || canonicalModelId(sublabel)
          || (${JSON.stringify(VERSIONLESS_MODEL_IDS)}.includes(sublabel) ? sublabel : '');
      };
`;

// Browser-side primitives shared by discovery, selection and read-back.
const DOM = String.raw`
    const normalize = value => String(value || '').replace(/\s+/g, ' ').trim().toLowerCase();
    const isVisible = el => {
        if (!(el instanceof HTMLElement) || el.closest('[hidden], [inert], [aria-hidden="true" i]')) return false;
        if (getComputedStyle(el).pointerEvents === 'none') return false;
        if (el.checkVisibility && !el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return false;
        for (let node = el.checkVisibility ? null : el; node; node = node.parentElement) {
            const style = getComputedStyle(node);
            if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') return false;
        }
        const rect = el.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
    };
`;

const PICKER = String.raw`
    const findModelPicker = () => {
        const buttons = Array.from(document.querySelectorAll('button, [role="button"], [data-model-selector]'))
            .filter(button => !button.matches(':disabled, [aria-disabled="true"]') && isVisible(button)
                && !button.closest('[role="menu"], [role="listbox"], gem-menu'));
        const selector = /^(?:(?:open|show) )?(?:mode|model)[\s-]*(?:selector|picker)\b|^(?:select|choose|switch|change)[\s-]+model\b|^(?:模式选择器|选择模型)/i;
        const named = buttons.find(button => selector.test(normalize(button.getAttribute('aria-label'))))
            || buttons.find(button => button.hasAttribute('data-model-selector') || button.matches('bard-mode-switcher button[aria-haspopup]'));
        if (named) return named;
        // Bare variant buttons have no explicit selector label. A generic
        // version number or the word "model" on a page action is insufficient.
        const variant = /^(?:gemini[\s-]+)?(?:\d+(?:\.\d+)?[\s-]+)?(?:flash(?:[\s-]*(?:lite|thinking))?|lite|pro|ultra|nano)$/i;
        const candidates = buttons.filter(button => variant.test(normalize(button.getAttribute('aria-label') || button.textContent)));
        return candidates.sort((a, b) => {
            const left = a.getBoundingClientRect();
            const right = b.getBoundingClientRect();
            return left.top - right.top || left.left - right.left;
        })[0];
    };
`;

export function openModelPickerScript() {
    return `(() => {
        ${DOM}${PICKER}
        const picker = findModelPicker();
        if (!picker) return { ok: false, reason: 'Model picker not found' };
        picker.click();
        const menuId = picker.getAttribute('aria-controls');
        return menuId ? { ok: true, menuId } : { ok: true };
    })()`;
}

function menuItems(menuId) {
    return `
        ${DOM}
        const menuId = ${JSON.stringify(menuId || '')};
        const root = menuId ? document.getElementById(menuId) : document;
        const rows = Array.from(root?.querySelectorAll(
            ':is([role="menu"], [role="listbox"], gem-menu) :is(button, [role="button"], li, [role="menuitem"], [role="menuitemradio"], [role="option"], [role="radio"], gem-menu-item), ' +
            ':is([role="dialog"], [aria-modal="true"]) :is([role="menuitem"], [role="menuitemradio"], [role="option"]), gem-menu-item'
        ) ?? []).filter(isVisible);
    `;
}

export function readMenuModelsScript(menuId) {
    return `(() => {
        ${menuItems(menuId)}${MODEL_PARSER}
        const ids = new Set(rows.map(modelIdForRow).filter(Boolean));
        // Thinking controls belong to the active selection, not all models.
        return Array.from(ids, model => ({ model, thinkingValues: [] }));
    })()`;
}

export function selectModelInMenuScript(modelId, menuId) {
    return `(() => {
        ${menuItems(menuId)}${MODEL_PARSER}
        const target = ${JSON.stringify(modelId)};
        const match = target && rows.find(row => !row.matches(':disabled, [aria-disabled="true"]')
            && modelIdForRow(row) === target);
        if (!match) return { ok: false, reason: 'Model "' + target + '" not found in picker menu' };
        match.click();
        return { ok: true };
    })()`;
}

export function getCurrentGeminiModelScript(menuId) {
    return `(() => {
        ${menuItems(menuId)}${PICKER}${MODEL_PARSER}
        const picker = findModelPicker();
        if (!picker) return '';
        const current = canonicalModelId(picker.textContent) || canonicalModelId(picker.getAttribute('aria-label'));
        if (current) return current;
        const controlled = menuId || picker.getAttribute('aria-controls');
        const selected = rows.find(row => row.matches('[aria-checked="true"], [aria-selected="true"]')
            && (!controlled || document.getElementById(controlled)?.contains(row)));
        return modelIdForRow(selected);
    })()`;
}

export function clickThinkingToggleInMenuScript(menuId) {
    return `(() => {
        ${menuItems(menuId)}
        const toggle = rows.find(row => !row.matches(':disabled, [aria-disabled="true"]')
            && (row.getAttribute('value') === 'thinking_level' || /思考等级|thinking level|thinking mode/i.test(normalize(row.textContent))));
        if (!toggle) return false;
        toggle.click();
        return toggle.getAttribute('aria-controls') || true;
    })()`;
}

export function dismissModelMenuScript(menuId) {
    return `(() => {
        ${DOM}
        const menuId = ${JSON.stringify(menuId || '')};
        const menus = menuId ? [document.getElementById(menuId)] : document.querySelectorAll('[role="menu"], [role="listbox"], gem-menu, gem-menu-item');
        if (Array.from(menus).some(isVisible)) document.body.click();
    })()`;
}

export function selectThinkingInMenuScript(thinkingValue, readOnly, menuId) {
    const normalizedValue = String(thinkingValue || '').trim().toLowerCase();
    const labels = THINKING_LEVELS[normalizedValue];
    if (!Array.isArray(labels)) return '(() => "")()';
    return `
    (() => {
      const candidateLabels = ${JSON.stringify(labels)};

      ${menuItems(menuId)}
      const textOf = (node) => [
        node?.textContent || '',
        node instanceof HTMLElement ? (node.innerText || '') : '',
        node?.getAttribute?.('aria-label') || '',
        node?.getAttribute?.('title') || '',
        node?.getAttribute?.('data-tooltip') || '',
      ].join(' ');

      const matchesThinking = (node) => {
        const combined = normalize(textOf(node));
        if (!combined) return false;
        const labelText = normalize(node.querySelector?.('.label')?.textContent || combined);
        return candidateLabels.some((label) => labelText === label || labelText.startsWith(label + ' ') || (label.charCodeAt(0) > 127 && labelText.startsWith(label)));
      };

      const candidates = rows.filter(node => !node.matches(':disabled, [aria-disabled="true"]') && matchesThinking(node));

      if (${readOnly}) {
        const selected = candidates.find(node => node.getAttribute('aria-checked') === 'true' || node.getAttribute('aria-selected') === 'true' || node.querySelector('[aria-label="Selected"], .selected'));
        return selected ? (selected.textContent || '').trim() : '';
      }
      const target = candidates[0];
      if (!target) return '';
      const matchedLabel = (target.textContent || '').trim();
      target.click();
      return matchedLabel;
    })()
    `;
}
