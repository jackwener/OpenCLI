// Run in the same evaluation as the submit action. Textareas expose value,
// while rich editors encode line breaks as paragraphs or explicit <br>s.
function matchesPrompt(composer, expected) {
    if (!composer || !expected.trim()) return false;
    const normalize = value => value.replace(/\r\n?/g, '\n').replace(/\u00a0/g, ' ').trim();
    if (composer instanceof HTMLTextAreaElement || composer instanceof HTMLInputElement) {
        return normalize(composer.value) === normalize(expected);
    }

    const read = node => {
        if (node.nodeType === Node.TEXT_NODE) return node.nodeValue;
        if (node.nodeName === 'BR') return '\n';
        if (node.nodeType !== Node.ELEMENT_NODE || node.getAttribute('contenteditable') === 'false') return '';
        const text = Array.from(node.childNodes, read).join('');
        return /^(P|DIV)$/.test(node.nodeName) && !text.endsWith('\n') ? text + '\n' : text;
    };
    return normalize(read(composer)) === normalize(expected);
}

export function matchesPromptExpression(text) {
    return `(${matchesPrompt.toString()})(composer, ${JSON.stringify(text)})`;
}
