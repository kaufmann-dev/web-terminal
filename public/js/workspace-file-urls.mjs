export function isMarkdownFile(path) {
  return /\.(?:md|markdown)$/i.test(path);
}

export function fileContentUrl(path, { download = false } = {}) {
  const encoded = path.split('/').filter(Boolean).map(encodeURIComponent).join('/');
  return `/api/files/content/${encoded}${download ? '?download=1' : ''}`;
}

export function fileOpenUrl(path) {
  const url = fileContentUrl(path);
  return isMarkdownFile(path) ? `${url}?view=markdown` : url;
}
