/** Browser-side identity. Matching must stay independent of rendered previews. */
export const REF_FINGERPRINT_JS = `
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
