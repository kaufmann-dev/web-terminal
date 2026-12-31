const CONTENT_PATH = '/api/files/content/';

// The images, PDFs, audio, and video that browsers show themselves.
const INLINE_TYPES = new Map([
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.gif', 'image/gif'],
  ['.webp', 'image/webp'],
  ['.avif', 'image/avif'],
  ['.svg', 'image/svg+xml'],
  ['.bmp', 'image/bmp'],
  ['.ico', 'image/x-icon'],
  ['.pdf', 'application/pdf'],
  ['.mp3', 'audio/mpeg'],
  ['.m4a', 'audio/mp4'],
  ['.wav', 'audio/wav'],
  ['.ogg', 'audio/ogg'],
  ['.opus', 'audio/ogg'],
  ['.flac', 'audio/flac'],
  ['.mp4', 'video/mp4'],
  ['.m4v', 'video/mp4'],
  ['.mov', 'video/quicktime'],
  ['.webm', 'video/webm'],
]);

export function inlineFileType(path) {
  const extension = /[^/](\.[^./]+)$/.exec(path)?.[1];
  return extension && INLINE_TYPES.get(extension.toLowerCase());
}

// The view a file opens in, or null when the browser shows the file itself.
export function filePreviewType(path) {
  if (/\.(?:md|markdown)$/i.test(path)) return 'markdown';
  if (/\.html?$/i.test(path)) return 'html';
  return /\.jsonl$/i.test(path) ? 'jsonl' : null;
}

// What the extension says about a file: a view, 'image', 'audio', 'video', 'pdf', 'model', or null.
export function fileKind(path) {
  if (/\.stl$/i.test(path)) return 'model';
  const type = inlineFileType(path);
  if (type === 'application/pdf') return 'pdf';
  return type ? type.split('/')[0] : filePreviewType(path);
}

// The server ignores `version`. It gives a changed picture an address of its own, because browsers take a picture that
// is still in the page for the new one without asking.
export function fileContentUrl(path, { download = false, version = null } = {}) {
  const encoded = path.split('/').filter(Boolean).map(encodeURIComponent).join('/');
  return `${CONTENT_PATH}${encoded}${download ? '?download=1' : version ? `?version=${version}` : ''}`;
}

export function fileOpenUrl(path) {
  const url = fileContentUrl(path);
  const preview = filePreviewType(path);
  return preview ? `${url}?view=${preview}` : url;
}

// The page on which a file can be changed, in a tab of its own, or null.
export function fileEditUrl(path) {
  const type = filePreviewType(path);
  if (type === 'markdown') return `${fileContentUrl(path)}?view=edit`;
  return type === 'jsonl' ? fileOpenUrl(path) : null;
}

// The file that a link of this app shows, or null for downloads and all other links.
export function filePathFromUrl(link, origin) {
  if (!URL.canParse(link)) return null;
  const url = new URL(link);
  if (url.origin !== origin || !url.pathname.startsWith(CONTENT_PATH)
    || url.searchParams.get('download') === '1') return null;
  try {
    const names = url.pathname.slice(CONTENT_PATH.length).split('/').filter(Boolean).map(decodeURIComponent);
    return names.length ? `/${names.join('/')}` : null;
  } catch {
    return null;
  }
}
