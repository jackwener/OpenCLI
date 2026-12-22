/** Browser-side identity. Matching must stay independent of rendered previews. */
export const REF_LIVE_JS = `
  function liveElement(record) {
    const el = record?.element?.deref?.();
    if (!el || !el.isConnected) return null;
    if (Array.isArray(record?.frameChain) && record.frameChain.length > 0) {
      for (const frameRef of record.frameChain) {
        const frame = frameRef?.deref?.();
        if (!frame || !frame.isConnected) return null;
      }
      const leaf = record.frameChain[record.frameChain.length - 1]?.deref?.();
      if (!leaf || (leaf.contentDocument && el.ownerDocument !== leaf.contentDocument)) return null;
      return el;
    }
    let doc = el.ownerDocument;
    while (doc && doc !== document) {
      const frameEl = doc.defaultView?.frameElement;
      if (!frameEl || !frameEl.isConnected) return null;
      doc = frameEl.ownerDocument;
    }
    return doc === document ? el : null;
  }

  function liveFrameChain(el, record) {
    if (Array.isArray(record?.frameChain) && record.frameChain.length > 0) {
      const chain = [];
      for (const frameRef of record.frameChain) {
        const frame = frameRef?.deref?.();
        if (!frame || !frame.isConnected) return [];
        chain.push(frame);
      }
      const leaf = chain[chain.length - 1];
      if (leaf && (!leaf.contentDocument || el?.ownerDocument === leaf.contentDocument)) {
        return chain;
      }
    }
    const derived = [];
    let doc = el?.ownerDocument;
    while (doc && doc !== document) {
      const frameEl = doc.defaultView?.frameElement;
      if (!frameEl || !frameEl.isConnected) break;
      derived.unshift(frameEl);
      doc = frameEl.ownerDocument;
    }
    return derived;
  }
`;

export const REF_FRAME_OFFSET_JS = `
  function frameOffsetOf(frames) {
    let x = 0;
    let y = 0;
    if (!Array.isArray(frames)) return { x, y };
    for (const frame of frames) {
      if (!frame || typeof frame.getBoundingClientRect !== 'function') continue;
      const r = frame.getBoundingClientRect();
      x += r.left + (frame.clientLeft || 0);
      y += r.top + (frame.clientTop || 0);
    }
    return { x, y };
  }
`;

export const REF_FINGERPRINT_JS = `
  function deriveFrameChain(el) {
    const chain = [];
    let doc = el?.ownerDocument;
    while (doc && doc !== document) {
      const frameEl = doc.defaultView?.frameElement;
      if (!frameEl) break;
      chain.unshift(frameEl);
      doc = frameEl.ownerDocument;
    }
    return chain;
  }
  function bindRef(el, fingerprint = fingerprintOf(el), frameChain = null) {
    const chain = Array.isArray(frameChain) && frameChain.length > 0 ? frameChain : deriveFrameChain(el);
    return chain.length > 0
      ? { ...fingerprint, element: new WeakRef(el), frameChain: chain.map(f => new WeakRef(f)) }
      : { ...fingerprint, element: new WeakRef(el) };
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
