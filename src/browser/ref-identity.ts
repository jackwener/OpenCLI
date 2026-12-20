/** Browser-side identity. Matching must stay independent of rendered previews. */
export const REF_LIVE_JS = `
  function liveElement(record) {
    const el = record?.element?.deref();
    return el?.isConnected && el.ownerDocument === document ? el : null;
  }
`;

export const REF_FINGERPRINT_JS = `
  function bindRef(el, fingerprint = fingerprintOf(el)) {
    return { ...fingerprint, element: new WeakRef(el) };
  }
  function fingerprintOf(el) {
    return {
      tag: el.tagName.toLowerCase(),
      role: el.getAttribute('role') || '',
      text: (el.textContent || '').trim().slice(0, 30),
      ariaLabel: el.getAttribute('aria-label') || '',
      id: el.id || '',
      testId: el.getAttribute('data-testid') || el.getAttribute('data-test') || '',
    };
  }
`;

export const REF_MATCH_JS = `
  ${REF_LIVE_JS}
  ${REF_FINGERPRINT_JS}
  function classifyMatch(fp, live) {
    if (fp.tag !== live.tag || (fp.id && fp.id !== live.id) || (fp.testId && fp.testId !== live.testId)) {
      return 'mismatch';
    }
    const textMatches = !fp.text || (live.text && (live.text.startsWith(fp.text) || fp.text.startsWith(live.text)));
    if (textMatches && (!fp.role || fp.role === live.role) && (!fp.ariaLabel || fp.ariaLabel === live.ariaLabel)) {
      return 'exact';
    }
    // A stable DOM or test ID survives label changes and localization.
    return fp.id || fp.testId ? 'stable' : 'mismatch';
  }
`;

// Short-lived reverse lookup only. Keeping a page-wide Map here would pin detached nodes.
export const REF_INDEX_JS = `
  ${REF_MATCH_JS}
  function liveRefs(identity) {
    const refs = new Map();
    for (const [ref, fp] of Object.entries(identity)) {
      const el = liveElement(fp);
      if (el && classifyMatch(fp, fingerprintOf(el)) !== 'mismatch') refs.set(el, ref);
    }
    return refs;
  }
`;
