// The GitHub token at rest: encrypted with a passphrase, using only the browser's Web Crypto.
//   chrome.storage.local    tokenBox  { v, iterations, salt, iv, data }   on disk, encrypted
//   chrome.storage.session  token     the unlocked token                  memory only, gone when Chrome quits
// The passphrase itself is never stored.

export const MIN_PASSPHRASE = 12;
const ITERATIONS = 600000; // PBKDF2-HMAC-SHA256: makes each guess against a stolen file slow

const toB64 = (bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes)));
const fromB64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

async function deriveKey(passphrase, salt, iterations) {
  // NFKC, so the same characters typed on another keyboard give the same key.
  const raw = new TextEncoder().encode(passphrase.normalize('NFKC'));
  const base = await crypto.subtle.importKey('raw', raw, 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', hash: 'SHA-256', salt, iterations }, base,
    { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'],
  );
}

export async function encryptToken(token, passphrase) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await deriveKey(passphrase, salt, ITERATIONS);
  const data = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(token));
  return { v: 1, iterations: ITERATIONS, salt: toB64(salt), iv: toB64(iv), data: toB64(data) };
}

// Null when the passphrase is wrong (or the saved data was changed): AES-GCM can't tell which.
export async function decryptToken(box, passphrase) {
  try {
    const key = await deriveKey(passphrase, fromB64(box.salt), box.iterations);
    return new TextDecoder().decode(
      await crypto.subtle.decrypt({ name: 'AES-GCM', iv: fromB64(box.iv) }, key, fromB64(box.data)));
  } catch {
    return null;
  }
}

// Remove the unencrypted token that versions before the passphrase lock kept in `settings`.
async function dropPlainToken() {
  const { settings } = await chrome.storage.local.get('settings');
  if (!settings || !('token' in settings)) return;
  const { token, ...rest } = settings;
  await chrome.storage.local.set({ settings: rest });
}

// state: 'none' (no token) | 'locked' | 'unlocked' | 'plain' (saved unencrypted by an older version)
export async function readToken() {
  const [{ tokenBox, settings }, { token }] = await Promise.all([
    chrome.storage.local.get(['tokenBox', 'settings']), chrome.storage.session.get('token'),
  ]);
  if (tokenBox) return token ? { token, state: 'unlocked' } : { token: '', state: 'locked' };
  return settings?.token ? { token: settings.token, state: 'plain' } : { token: '', state: 'none' };
}

export async function protectToken(token, passphrase) {
  const tokenBox = await encryptToken(token, passphrase);
  await chrome.storage.session.set({ token });
  await chrome.storage.local.set({ tokenBox });
  await dropPlainToken();
}

export async function unlockToken(passphrase) {
  const { tokenBox } = await chrome.storage.local.get('tokenBox');
  const token = tokenBox && await decryptToken(tokenBox, passphrase);
  if (!token) return false;
  await chrome.storage.session.set({ token });
  return true;
}

export const lockToken = () => chrome.storage.session.remove('token');

export async function removeToken() {
  await chrome.storage.session.remove('token');
  await chrome.storage.local.remove('tokenBox');
  await dropPlainToken();
}
