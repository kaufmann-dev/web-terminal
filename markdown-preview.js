'use strict';

const path = require('node:path').posix;
const MarkdownIt = require('markdown-it');
const GithubSlugger = require('github-slugger').default;
const yaml = require('js-yaml');
const { isWorkspaceImage } = require('./workspace-file-store');
const { escapeHtml } = require('./file-preview');
const { fileContentUrl, fileOpenUrl, filePreviewType } = require('./public/js/workspace-file-urls.mjs');

const MAX_MARKDOWN_BYTES = 512 * 1024;
const HEADING_PREFIX = 'md-';
// Bare web addresses become links; names that only look like one, such as notes.md, do not.
const markdown = new MarkdownIt({ html: false, linkify: true });
markdown.linkify.set({ fuzzyLink: false, fuzzyEmail: false });
const FRONTMATTER = /^---[ \t]*\r?\n(?:([\s\S]*?)\r?\n)?(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/;
const MAX_FRONTMATTER_VALUES = 1000;
// Goes into a style attribute, so nothing but a color may match. Three digits could be an issue number.
const COLOR = /^(?:#(?:[0-9a-f]{6}|[0-9a-f]{8})|(?:rgb|hsl)a?\([\d\s.,%/]+\))$/i;
const DIAGRAM_FONT_IMPORT = /^\s*@import url\('https:\/\/fonts\.googleapis\.com\/[^']*'\);\n/gm;

// Both packages are ES modules that cannot be required. Math renders with KaTeX; KaTeX's strict-mode
// warnings would echo document content into the server log, so they are ignored.
const markdownReady = Promise.all([
  import('@mdit/plugin-katex-slim'),
  import('beautiful-mermaid'),
]).then(([{ katex }, { renderMermaidSVG }]) => {
  markdown.use(katex, { delimiters: 'dollars', logger: () => 'ignore' });
  return renderMermaidSVG;
});

// Mermaid diagrams carry a <style> block, the only inline style element on the page.
const MARKDOWN_CSP = [
  'sandbox allow-same-origin allow-downloads allow-popups allow-popups-to-escape-sandbox',
  "default-src 'none'",
  "script-src 'none'",
  "style-src 'self' 'unsafe-inline'",
  "style-src-attr 'unsafe-inline'",
  "font-src 'self'",
  "img-src 'self'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'self'",
].join('; ');

function localReference(url, documentPath) {
  if (/^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(url)) return null;

  const [pathname] = url.split(/[?#]/, 1);
  const hash = url.indexOf('#');
  try {
    const segments = pathname.split('/').map(decodeURIComponent);
    if (segments.some((segment) => /[\\/\x00-\x1f\x7f]/.test(segment))) return null;
    return {
      filePath: pathname ? path.resolve(path.dirname(documentPath), segments.join('/')) : documentPath,
      fragment: hash === -1 ? null : decodeURIComponent(url.slice(hash + 1)),
    };
  } catch {
    return null;
  }
}

function linkTarget(url, documentPath) {
  if (/^https?:\/\//i.test(url) && URL.canParse(url)) return url;

  const reference = localReference(url, documentPath);
  if (!reference) return null;
  const { filePath, fragment } = reference;
  const hash = fragment === null ? ''
    : '#' + (fragment && filePreviewType(filePath) === 'markdown' ? HEADING_PREFIX : '') + encodeURIComponent(fragment);
  return url.startsWith('#') ? hash : fileOpenUrl(filePath) + hash;
}

function headingText(tokens) {
  return tokens.map((token) => {
    if (token.type === 'text' || token.type === 'code_inline') return token.content;
    if (token.type === 'image') return headingText(token.children);
    return token.type === 'softbreak' || token.type === 'hardbreak' ? ' ' : '';
  }).join('');
}

markdown.renderer.rules.heading_open = (tokens, index, options, env, renderer) => {
  const text = headingText(tokens[index + 1].children);
  tokens[index].attrSet('id', HEADING_PREFIX + env.slugger.slug(text));
  return renderer.renderToken(tokens, index, options);
};

markdown.renderer.rules.link_open = (tokens, index, options, env, renderer) => {
  const token = tokens[index];
  const target = linkTarget(token.attrGet('href'), env.documentPath);
  if (target) token.attrSet('href', target);
  else token.attrs.splice(token.attrIndex('href'), 1);
  // The file viewer frames this page, and only other Markdown files can open inside the frame.
  if (target && !target.startsWith('#') && !/^\/[^?]*\?view=markdown(?:#|$)/.test(target)) {
    token.attrSet('target', '_blank');
    token.attrSet('rel', 'noopener');
  }
  return renderer.renderToken(tokens, index, options);
};

const renderImage = markdown.renderer.rules.image;
markdown.renderer.rules.image = (tokens, index, options, env, renderer) => {
  const token = tokens[index];
  const src = token.attrGet('src');
  const reference = src && !src.startsWith('#') && localReference(src, env.documentPath);
  if (!reference || !isWorkspaceImage(reference.filePath)) {
    return escapeHtml(headingText(token.children));
  }
  token.attrSet('src', fileContentUrl(reference.filePath));
  token.attrSet('loading', 'lazy');
  token.attrSet('decoding', 'async');
  return renderImage(tokens, index, options, env, renderer);
};

// `- [ ]` and `- [x]` list items show a checkbox, as on GitHub.
markdown.core.ruler.after('inline', 'task-lists', ({ tokens, Token }) => {
  for (let index = 2; index < tokens.length; index += 1) {
    const [text] = tokens[index].children ?? [];
    const marker = tokens[index - 2].type === 'list_item_open' && text?.type === 'text'
      && /^\[([ xX])\]\s+/.exec(text.content);
    if (!marker) continue;
    text.content = text.content.slice(marker[0].length);
    const checkbox = new Token('html_inline', '', 0);
    checkbox.content = `<input type="checkbox" disabled${marker[1] === ' ' ? '' : ' checked'}> `;
    tokens[index].children.unshift(checkbox);
    tokens[index - 2].attrJoin('class', 'markdown-task');
  }
});

// A paragraph that is bold from start to end acts as a heading, so printing keeps it with what follows.
markdown.renderer.rules.paragraph_open = (tokens, index, options, _env, renderer) => {
  const children = tokens[index + 1].children.filter((child) => child.type !== 'text' || child.content);
  let depth = 0;
  const bold = children.length > 2 && children.every((child, position) => {
    depth += child.type === 'strong_open' ? 1 : child.type === 'strong_close' ? -1 : 0;
    return depth > 0 || position === children.length - 1;
  });
  if (bold) tokens[index].attrSet('class', 'markdown-subheading');
  return renderer.renderToken(tokens, index, options);
};

markdown.renderer.rules.table_open = (tokens, index, options, _env, renderer) =>
  '<div class="markdown-table" role="region" aria-label="Scrollable table" tabindex="0">'
  + renderer.renderToken(tokens, index, options);

markdown.renderer.rules.table_close = (tokens, index, options, _env, renderer) =>
  renderer.renderToken(tokens, index, options) + '</div>\n';

// A shape that the document fills with its own color keeps the theme's text color, which can be unreadable
// on it. Unless the document sets that too, the text gets black or white, whichever contrasts more with the
// fill. `y` is the fill's luminance, and at 0.18 both contrast equally.
function contrastDiagramText(svg) {
  return svg.replace(/<g class="node"[\s\S]*?<\/g>/g, (node) => {
    const fill = node.match(/ fill="([^"]*)"/)?.[1];
    if (!fill || /^(?:var\(|none$|transparent$)/i.test(fill)) return node;
    const channel = 'clamp(0, (0.18 - y) * 1e9, 1)';
    const color = `fill="color(from ${fill} xyz-d65 calc(0.95 * ${channel}) ${channel} calc(1.09 * ${channel}))"`;
    return node.replaceAll('fill="var(--_text)"', () => color);
  });
}

// beautiful-mermaid reads `A-->B` as a node named `A--` and rejects `graph TD;`. Outside labels, put
// spaces around flowchart arrows and end statements with line breaks.
const FLOWCHART_PARTS = /"[^"]*"|\[[^\]]*\]|\([^)]*\)|\{[^}]*\}|\|[^|]*\||;|<?(?:--+|-\.+-|==+)>?/g;
function normalizeDiagram(source) {
  if (!/^\s*(?:graph|flowchart)\b/.test(source)) return source;
  return source.replace(FLOWCHART_PARTS, (part, offset) => {
    if (part === ';') return '\n';
    if (part.startsWith('|')) return `${part} `;
    // An arrow's `|label|` has to follow it directly.
    return /^<?[-=]/.test(part) ? ` ${part}${source[offset + part.length] === '|' ? '' : ' '}` : part;
  });
}

// Diagram colors come from the page's theme tokens. Inside the SVG, --accent, --muted, --surface, and --border
// are the library's names for the options below. The stylesheet sizes each diagram from the width the renderer gives it.
const renderFence = markdown.renderer.rules.fence;
markdown.renderer.rules.fence = (tokens, index, options, env, renderer) => {
  const token = tokens[index];
  if (token.info.trim().split(/\s+/, 1)[0] !== 'mermaid') {
    return renderFence(tokens, index, options, env, renderer);
  }
  try {
    const svg = env.renderMermaid(normalizeDiagram(token.content), {
      bg: 'var(--page)', fg: 'var(--foreground)', line: 'var(--muted-foreground)', accent: 'var(--muted-foreground)',
      muted: 'var(--muted-foreground)', surface: 'var(--diagram-fill)', border: 'transparent',
      transparent: true, font: 'Inter',
    });
    const width = Math.ceil(svg.match(/^<svg [^>]*?\bwidth="([\d.]+)"/)[1]);
    return `<div class="markdown-diagram" style="--diagram-width: ${width}px" role="region" `
      + 'aria-label="Scrollable diagram" tabindex="0">' + contrastDiagramText(svg.replace(DIAGRAM_FONT_IMPORT, '')) + '</div>\n';
  } catch (error) {
    return '<p class="markdown-diagram-error">Diagram could not be rendered: '
      + escapeHtml(error.message) + '</p>\n' + renderFence(tokens, index, options, env, renderer);
  }
};

// YAML frontmatter is shown by the shape of its values, whatever their names. A mapping has a row for each key,
// at every level. A list of plain values becomes tags. Mappings of plain values that belong together, because
// they are in one list or mapping and have a key in common, become a table with a row for each. Lines separate
// the entries of lists and tables, but not the keys of a mapping. Each nested
// top-level value scrolls on its own, so long text in other rows still wraps to the page. The value budget stops
// aliases from expanding without bound.
const isPlain = (value) => value === null || typeof value !== 'object';
const isRecord = (value) => !isPlain(value) && !Array.isArray(value) && Object.values(value).every(isPlain);
const haveCommonKey = ([first, ...rest]) => Object.keys(first).some((key) => rest.every((item) => Object.hasOwn(item, key)));

function frontmatterTable(data) {
  let budget = MAX_FRONTMATTER_VALUES;
  const heading = (key) => '<th scope="row">' + escapeHtml(key) + '</th>';
  const cell = (value) => {
    if (--budget < 0) throw new RangeError('Frontmatter is too large.');
    if (value === null || value === undefined) return '';
    if (isPlain(value)) {
      const text = escapeHtml(String(value));
      return COLOR.test(value) ? `<span class="markdown-swatch" style="background: ${text}"></span>${text}` : text;
    }
    const isList = Array.isArray(value);
    const items = Object.values(value);
    if (isList && items.every(isPlain)) return items.map((item) => '<span class="tag">' + cell(item) + '</span>').join(' ');
    if (items.length > 1 && items.every(isRecord) && haveCommonKey(items)) return records(value, isList);
    return (isList ? '<table class="markdown-records">' : '<table>') + '<tbody>' + Object.entries(value).map(([key, item]) => (
      '<tr>' + (isList ? '' : heading(key)) + '<td>' + cell(item) + '</td></tr>')).join('') + '</tbody></table>';
  };
  const records = (value, isList) => {
    const keys = [...new Set(Object.values(value).flatMap(Object.keys))];
    return '<table class="markdown-records"><thead><tr>' + (isList ? '' : '<td></td>')
      + keys.map((key) => '<th>' + escapeHtml(key) + '</th>').join('') + '</tr></thead><tbody>'
      + Object.entries(value).map(([name, item]) => '<tr>' + (isList ? '' : heading(name))
        + keys.map((key) => '<td>' + cell(Object.hasOwn(item, key) ? item[key] : null) + '</td>').join('') + '</tr>').join('')
      + '</tbody></table>';
  };
  return '<table><tbody>' + Object.entries(data).map(([key, value]) => (
    '<tr>' + heading(key) + '<td>' + (isPlain(value) ? cell(value)
      : '<div class="markdown-frontmatter-scroll" role="region" aria-label="' + escapeHtml(key)
        + '" tabindex="0">' + cell(value) + '</div>') + '</td></tr>')).join('') + '</tbody></table>';
}

function renderFrontmatter(source) {
  if (!source?.trim()) return '';
  try {
    const data = yaml.load(source);
    if (data && typeof data === 'object' && !Array.isArray(data)) {
      return '<div class="markdown-table markdown-frontmatter" role="region" aria-label="Frontmatter" tabindex="0">'
        + frontmatterTable(data) + '</div>\n';
    }
  } catch { /* Invalid or oversized YAML is shown as source. */ }
  return '<pre class="markdown-frontmatter"><code class="language-yaml">' + escapeHtml(source) + '</code></pre>\n';
}

async function readMarkdownPreview(file, documentPath) {
  const actions = { source: true, download: true };
  const oversized = { status: 413, message: 'This file exceeds the 512 KiB preview limit.', ...actions };
  let bytes;
  try {
    if (file.size > MAX_MARKDOWN_BYTES) return oversized;
    const chunks = [];
    for await (const chunk of file.handle.createReadStream({
      start: 0, end: MAX_MARKDOWN_BYTES, autoClose: false,
    })) {
      chunks.push(chunk);
    }
    bytes = Buffer.concat(chunks);
  } finally {
    await file.handle.close();
  }
  if (bytes.length > MAX_MARKDOWN_BYTES) return oversized;

  let text;
  try {
    if (!bytes.includes(0)) text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch { /* Invalid UTF-8. */ }
  if (text === undefined) {
    return { status: 415, message: 'This file is not valid UTF-8 Markdown.', download: true };
  }

  const renderMermaid = await markdownReady;
  const frontmatter = text.match(FRONTMATTER);
  const body = frontmatter ? text.slice(frontmatter[0].length) : text;
  const content = (frontmatter ? renderFrontmatter(frontmatter[1]) : '')
    + markdown.render(body, { documentPath, slugger: new GithubSlugger(), renderMermaid });
  return { content, message: content ? '' : 'This file is empty.', edit: true, ...actions };
}

module.exports = { MARKDOWN_CSP, MAX_MARKDOWN_BYTES, readMarkdownPreview };
