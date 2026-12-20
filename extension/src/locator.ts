/**
 * Extension-side locator wait. Codex compiles getByRole/getByLabel into
 * `internal:role=` selectors and waits inside playwright_locator_*; we keep
 * OpenCLI's structured {role,name,label,text,testid,css} envelope and wait
 * on this debugger session instead of a CLI-side poll.
 */

export type LocatorSpec = {
  css?: string;
  role?: string;
  name?: string;
  label?: string;
  text?: string;
  testid?: string;
};

export function locatorWaitExpression(locator: LocatorSpec, timeoutMs: number, forClick = true): string {
  const timeout = Math.max(200, Math.min(timeoutMs, 120_000));
  const spec = JSON.stringify({
    css: locator.css ?? '',
    role: locator.role ?? '',
    name: locator.name ?? '',
    label: locator.label ?? '',
    text: locator.text ?? '',
    testid: locator.testid ?? '',
  });
  return `
    (async () => {
      const SPEC = ${spec};
      const deadline = Date.now() + ${timeout};
      const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

      function normalize(value) {
        return String(value || '').replace(/\\s+/g, ' ').trim().toLowerCase();
      }
      function includesNeedle(value, needle) {
        const n = normalize(needle);
        if (!n) return true;
        return normalize(value).includes(n);
      }
      function nativeRole(el) {
        const explicit = el.getAttribute('role');
        if (explicit) return explicit;
        const tag = el.tagName.toLowerCase();
        const type = (el.getAttribute('type') || '').toLowerCase();
        if (tag === 'button') return 'button';
        if (tag === 'a' && el.getAttribute('href')) return 'link';
        if (tag === 'textarea') return 'textbox';
        if (tag === 'select') return 'combobox';
        if (tag === 'option') return 'option';
        if (tag === 'input') {
          if (type === 'button' || type === 'submit' || type === 'reset') return 'button';
          if (type === 'checkbox') return 'checkbox';
          if (type === 'radio') return 'radio';
          if (type === 'search') return 'searchbox';
          return 'textbox';
        }
        return '';
      }
      function labelText(el) {
        const parts = [];
        if (el.id) {
          try {
            const label = document.querySelector('label[for="' + CSS.escape(el.id) + '"]');
            if (label) parts.push(label.textContent || '');
          } catch (_) {}
        }
        const parentLabel = el.closest && el.closest('label');
        if (parentLabel) parts.push(parentLabel.textContent || '');
        return parts.join(' ');
      }
      function accessibleName(el) {
        return [
          el.getAttribute('aria-label') || '',
          labelText(el),
          el.getAttribute('title') || '',
          el.getAttribute('placeholder') || '',
          el.textContent || '',
        ].join(' ');
      }
      function isVisible(el) {
        const rect = el.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) return false;
        if (${forClick} && el.closest(':disabled, [aria-disabled="true"], [inert]')) return false;
        try {
          const style = getComputedStyle(el);
          if (style.display === 'none' || style.visibility === 'hidden') return false;
        } catch (_) {}
        return true;
      }
      function collect() {
        if (SPEC.css) {
          try { return Array.from(document.querySelectorAll(SPEC.css)); }
          catch (e) {
            return { error: { code: 'invalid_selector', message: String(e && e.message || e) } };
          }
        }
        const candidates = Array.from(document.querySelectorAll('a[href],button,input,textarea,select,option,[role],[aria-label],[data-testid],[data-test],[test-id],label,[contenteditable="true"]'));
        return candidates.filter((el) => {
          if (SPEC.role && normalize(nativeRole(el)) !== normalize(SPEC.role)) return false;
          if (SPEC.name && !includesNeedle(accessibleName(el), SPEC.name)) return false;
          if (SPEC.label && !includesNeedle(labelText(el), SPEC.label)) return false;
          if (SPEC.text && !includesNeedle(el.textContent || '', SPEC.text)) return false;
          if (SPEC.testid) {
            const id = el.getAttribute('data-testid') || el.getAttribute('data-test') || el.getAttribute('test-id') || '';
            if (!includesNeedle(id, SPEC.testid)) return false;
          }
          return true;
        });
      }
      let lastCount = 0;
      while (Date.now() < deadline) {
        const found = collect();
        if (found && found.error) return found;
        const list = Array.isArray(found) ? found : [];
        lastCount = list.length;
        if (list.length > 1) {
          return {
            error: {
              code: 'semantic_ambiguous',
              message: 'Locator matched ' + list.length + ' elements',
              hint: 'Add --name/--label/--text/--testid or use a narrower selector.',
            },
            matches_n: list.length,
          };
        }
        if (list.length === 1 && isVisible(list[0])) {
          const el = list[0];
          try { el.scrollIntoView({ behavior: 'instant', block: 'center', inline: 'center' }); } catch (_) {}
          const r = el.getBoundingClientRect();
          if (${forClick} && typeof document.elementFromPoint === 'function') {
            const hit = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
            if (!hit || !el.contains(hit)) {
              await sleep(100);
              continue;
            }
          }
          window.__resolved = el;
          return {
            matches_n: 1,
            match_level: 'exact',
            rect: { x: r.x + r.width / 2, y: r.y + r.height / 2, w: r.width, h: r.height },
            tag: el.tagName.toLowerCase(),
            visibilityState: typeof document.visibilityState === 'string' ? document.visibilityState : 'unknown',
          };
        }
        await sleep(100);
      }
      return {
        error: {
          code: 'locator_timeout',
          message: lastCount === 0
            ? 'Locator did not match a unique visible element within ${timeout}ms'
            : 'Locator matched an element that stayed hidden, disabled or covered for ${timeout}ms',
          hint: lastCount === 0
            ? 'Try browser state, --source ax, or relax the locator.'
            : 'Scroll it into view, or wait for the UI to finish rendering.',
        },
        matches_n: lastCount,
      };
    })()
  `;
}

/** Verify the resolved node at the actual point. Only a hidden adapter uses DOM dispatch. */
export function locatorConfirmExpression(x: number, y: number, click: boolean): string {
  return `(() => {
    const el = window.__resolved;
    if (!el?.isConnected || el.closest(':disabled, [aria-disabled="true"], [inert]')) return false;
    if (!el.contains(document.elementFromPoint(${x}, ${y}))) return false;
    if (!${click}) return document.visibilityState === 'visible';
    if (typeof el.click !== 'function') return false;
    el.click();
    return true;
  })()`;
}

export function cursorOverlayExpression(x: number, y: number): string {
  return `
    (() => {
      const id = 'opencli-agent-cursor';
      let el = document.getElementById(id);
      if (!el) {
        el = document.createElement('div');
        el.id = id;
        el.setAttribute('aria-hidden', 'true');
        el.style.cssText = 'position:fixed;z-index:2147483647;pointer-events:none;width:14px;height:14px;margin-left:-7px;margin-top:-7px;border:2px solid #f97316;border-radius:50%;box-shadow:0 0 0 3px rgba(249,115,22,.25);transition:left 80ms linear,top 80ms linear;';
        document.documentElement.appendChild(el);
      }
      el.style.left = ${JSON.stringify(x)} + 'px';
      el.style.top = ${JSON.stringify(y)} + 'px';
    })()
  `;
}
