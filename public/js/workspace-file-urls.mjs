// The reader a file opens in, or null when the browser shows the file itself.
export function filePreviewType(path) {
  if (/\.(?:md|markdown)$/i.test(path)) return 'markdown';
  return /\.jsonl$/i.test(path) ? 'jsonl' : null;
}

export function fileContentUrl(path, { download = false } = {}) {
  const encoded = path.split('/').filter(Boolean).map(encodeURIComponent).join('/');
  return `/api/files/content/${encoded}${download ? '?download=1' : ''}`;
}

export function fileOpenUrl(path) {
  const url = fileContentUrl(path);
  const preview = filePreviewType(path);
  return preview ? `${url}?view=${preview}` : url;
}
