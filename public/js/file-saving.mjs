export const SIGN_IN_AGAIN = 'Your login session has expired. Sign in again in another tab, then retry.';

export function loadError({ status }) {
  if (status === 401) return new Error(SIGN_IN_AGAIN);
  return new Error(status === 403 ? 'The server does not have permission to read this file.'
    : 'This file is unavailable. It may have been moved or deleted.');
}

async function saveError(response, fallback) {
  if (response.status === 401) return new Error(SIGN_IN_AGAIN);
  const data = await response.json().catch(() => null);
  return Object.assign(new Error(data?.error || fallback), { status: response.status });
}

// Returns a function that saves text over the given version of a file and resolves to the new version. The error has
// the status 412 if the file no longer has that version.
export function createFileSaver(contentUrl) {
  let csrfToken = '';
  return async (text, version) => {
    try {
      if (!csrfToken) {
        const response = await fetch('/csrf-token', { cache: 'no-store' });
        if (!response.ok) throw await saveError(response, 'The changes could not be saved.');
        ({ csrfToken } = await response.json());
      }
      const response = await fetch(`${contentUrl}?${new URLSearchParams({ version })}`, {
        method: 'PUT',
        headers: { 'CSRF-Token': csrfToken, 'Content-Type': 'application/octet-stream' },
        body: new TextEncoder().encode(text),
      });
      if (!response.ok) throw await saveError(response, `The changes could not be saved (HTTP ${response.status}).`);
      return (await response.json()).version;
    } catch (error) {
      // A new login needs a new token.
      csrfToken = '';
      throw error;
    }
  };
}
