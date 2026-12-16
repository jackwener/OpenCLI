/** Browser-side text for user-facing reads and previews. Keep locator fingerprints independent. */
export const RENDERED_TEXT_JS = `
  // innerText can return raw textContent on an unrendered target.
  function isRendered(node) {
    if (node.closest?.('script, style, noscript, template, [hidden]')) return false;
    for (; node; node = node.parentElement) {
      if (node.checkVisibility?.({ visibilityProperty: true, opacityProperty: true, contentVisibilityAuto: true })) return true;
      const style = node.ownerDocument?.defaultView?.getComputedStyle(node);
      if (!style) return false;
      // display:contents has no box of its own but its children still render.
      if (node.checkVisibility && style.display !== 'contents') return false;
      if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse'
          || style.contentVisibility === 'hidden' || style.opacity === '0') return false;
    }
    return true;
  }
  function renderedText(el) {
    if (!isRendered(el)) return '';
    const text = el.innerText;
    if (typeof text === 'string') return text.trim();

    // SVG lacks innerText. Only collect text nodes with rendered parents.
    const walker = el.ownerDocument.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    let value = '';
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (node.parentElement && isRendered(node.parentElement)) value += node.data;
    }
    return value.trim();
  }
`;
