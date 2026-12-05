import GLib from 'gi://GLib';
import Pango from 'gi://Pango';

function escapeMarkup(text) {
    return GLib.markup_escape_text(text || '', -1);
}

function formatPlainSegment(segment) {
    let escaped = escapeMarkup(segment);

    // Markdown links [text](url) -> styled label
    escaped = escaped.replace(
        /\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g,
        '<span foreground="#62a0ea" underline="single">$1</span>'
    );

    // Bold: **text** or __text__
    escaped = escaped.replace(/\*\*([^*\n]+?)\*\*/g, '<b>$1</b>');
    escaped = escaped.replace(/__([^_\n]+?)__/g, '<b>$1</b>');

    // Strikethrough: ~~text~~
    escaped = escaped.replace(/~~([^~\n]+?)~~/g, '<s>$1</s>');

    // Italic: *text* (avoid matching stray asterisks with spaces)
    escaped = escaped.replace(/(^|[^\w*])\*([^\s*][^*\n]*?[^\s*]|[^\s*])\*(?!\*)/g, '$1<i>$2</i>');

    return escaped;
}

function formatInline(rawLine) {
    const codeRegex = /`([^`\n]+)`/g;
    let result = '';
    let lastIndex = 0;
    let match;

    while ((match = codeRegex.exec(rawLine)) !== null) {
        if (match.index > lastIndex)
            result += formatPlainSegment(rawLine.slice(lastIndex, match.index));
        result += `<span font_family="monospace" background="#2b2e39" foreground="#a5d8ff"> ${escapeMarkup(match[1])} </span>`;
        lastIndex = match.index + match[0].length;
    }

    if (lastIndex < rawLine.length)
        result += formatPlainSegment(rawLine.slice(lastIndex));

    return result;
}

export function markdownToPango(markdown) {
    if (!markdown)
        return '';

    const lines = String(markdown).replace(/\r\n/g, '\n').split('\n');
    const out = [];
    let inCodeBlock = false;
    let codeLang = '';
    let codeBuffer = [];

    const flushCodeBlock = () => {
        const header = codeLang
            ? `<span size="small" foreground="#868e96">${escapeMarkup(codeLang)}</span>\n`
            : '';
        const body = codeBuffer.length > 0
            ? `<span font_family="monospace" background="#252730" foreground="#e9ecef">${escapeMarkup(codeBuffer.join('\n'))}</span>`
            : '';
        if (header || body)
            out.push(`${header}${body}`);
        codeLang = '';
        codeBuffer = [];
    };

    for (const line of lines) {
        const fenceMatch = line.match(/^```(.*)$/);
        if (fenceMatch) {
            if (!inCodeBlock) {
                inCodeBlock = true;
                codeLang = fenceMatch[1].trim();
                codeBuffer = [];
            } else {
                inCodeBlock = false;
                flushCodeBlock();
            }
            continue;
        }

        if (inCodeBlock) {
            codeBuffer.push(line);
            continue;
        }

        // Horizontal rule
        if (/^\s*([-*_])\s*\1\s*\1[\s\-*_]*$/.test(line)) {
            out.push('<span foreground="#5c6370">────────────────────</span>');
            continue;
        }

        // Headings (# .. ####)
        const headingMatch = line.match(/^(#{1,4})\s+(.+)$/);
        if (headingMatch) {
            const level = headingMatch[1].length;
            const sizeAttr = level === 1 ? ' size="x-large"' : (level === 2 ? ' size="large"' : '');
            out.push(`<span${sizeAttr} weight="bold" foreground="#ffffff">${formatInline(headingMatch[2])}</span>`);
            continue;
        }

        // Blockquote
        const quoteMatch = line.match(/^>\s?(.*)$/);
        if (quoteMatch) {
            out.push(`<span foreground="#adb5bd">│ <i>${formatInline(quoteMatch[1])}</i></span>`);
            continue;
        }

        // Unordered list (- / * / +)
        const bulletMatch = line.match(/^(\s*)[-*+]\s+(.+)$/);
        if (bulletMatch) {
            const indent = '  '.repeat(Math.min(4, Math.floor(bulletMatch[1].length / 2)));
            out.push(`${indent}<span foreground="#62a0ea">•</span> ${formatInline(bulletMatch[2])}`);
            continue;
        }

        // Ordered list (1. item)
        const orderedMatch = line.match(/^(\s*)(\d+)\.\s+(.+)$/);
        if (orderedMatch) {
            const indent = '  '.repeat(Math.min(4, Math.floor(orderedMatch[1].length / 2)));
            out.push(`${indent}<b>${orderedMatch[2]}.</b> ${formatInline(orderedMatch[3])}`);
            continue;
        }

        out.push(formatInline(line));
    }

    if (inCodeBlock)
        flushCodeBlock();

    const markup = out.join('\n');
    try {
        const [ok] = Pango.parse_markup(markup, -1, '');
        if (ok)
            return markup;
    } catch {
        // Fallback to escaped plain text if markup ever fails validation
    }
    return escapeMarkup(markdown);
}
