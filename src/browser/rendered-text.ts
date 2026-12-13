/** Browser-side text for user-facing reads and previews. Keep locator fingerprints independent. */
export const RENDERED_TEXT_JS = `
  function renderedText(el) {
    // innerText on an unrendered target can return its entire textContent.
    function rendered(node) {
      if (node.closest?.('script, style, noscript, template, [hidden]')) return false;
      while (node.checkVisibility && !node.checkVisibility({ visibilityProperty: true })) {
        // display:contents has no box of its own but its children still render.
        if (getComputedStyle(node).display !== 'contents' || !node.parentElement) return false;
        node = node.parentElement;
      }
      return true;
    }
    if (!rendered(el)) return '';
    const text = el.innerText;
    if (typeof text === 'string') return text.trim();

    // SVG lacks innerText. Only collect text nodes with rendered parents.
    const walker = el.ownerDocument.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    let value = '';
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (node.parentElement && rendered(node.parentElement)) value += node.data;
    }
    return value.trim();
  }
`;
