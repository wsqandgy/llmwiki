// Talking to the server. The session is a cookie the page cannot read; what the page holds
// is the token it must send back with every change, so that a request made by another site
// in this browser is not taken for one of ours.

export class ApiError extends Error {
  constructor(status, code, message, details) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export const session = {
  /** null until the page has asked; then { kind, name, csrf, expiresAt } or false. */
  current: null,
  onSignedOut: () => {},
};

async function send(method, path, body) {
  const headers = { accept: 'application/json' };
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (method !== 'GET' && session.current) headers['x-llmwiki-csrf'] = session.current.csrf;
  let response;
  try {
    response = await fetch(path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      credentials: 'same-origin',
      cache: 'no-store',
      redirect: 'error',
    });
  } catch {
    throw new ApiError(0, 'network_error', 'The server could not be reached');
  }
  let data;
  try {
    data = await response.json();
  } catch {
    data = undefined;
  }
  if (response.ok) return data;
  const error = new ApiError(response.status, data?.code ?? 'error', data?.message ?? `Request failed (${response.status})`, data?.details);
  // The session ran out, or was ended from the server: back to the sign-in page.
  if (response.status === 401 && session.current && path !== '/web/login') {
    session.current = false;
    session.onSignedOut();
  }
  throw error;
}

export const api = {
  get: (path) => send('GET', path),
  post: (path, body) => send('POST', path, body ?? {}),
  put: (path, body) => send('PUT', path, body ?? {}),
  patch: (path, body) => send('PATCH', path, body ?? {}),
};

/** `/api/v1/spaces/<id>/…` */
export function spacePath(spaceId, rest = '') {
  return `/api/v1/spaces/${encodeURIComponent(spaceId)}${rest}`;
}

export function query(parameters) {
  const pairs = Object.entries(parameters).filter(([, value]) => value !== undefined && value !== null && value !== '');
  return pairs.length === 0 ? '' : `?${pairs.map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value)}`).join('&')}`;
}

export async function loadSession() {
  try {
    session.current = await send('GET', '/web/session');
  } catch (error) {
    if (error.status !== 401) throw error;
    session.current = false;
  }
  return session.current;
}

export async function signIn(credentials) {
  session.current = await send('POST', '/web/login', credentials);
  return session.current;
}

export async function signOut() {
  try {
    await send('POST', '/web/logout', {});
  } finally {
    session.current = false;
  }
}
