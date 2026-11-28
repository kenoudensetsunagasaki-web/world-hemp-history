// Pi認証: ブラウザの Pi.authenticate() が得た accessToken をサーバー側で検証し、
// 検証済みの uid / username だけを本人として扱う。検証後は独自セッションを発行する(D1に保存)。
const APPSTUDIO_LOGIN_URL = 'https://backend.appstudio-u7cm9zhmha0ruwv8.piappengine.com/pi/auth/v1/login';
const PI_ME_URL = 'https://api.minepi.com/v2/me';
export const SESSION_TTL_MS = 12 * 60 * 60 * 1000;

function randomToken() {
  const b = new Uint8Array(32);
  crypto.getRandomValues(b);
  return [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
}

async function readJson(res) {
  const text = await res.text();
  let data;
  try { data = text ? JSON.parse(text) : {}; } catch (e) { data = {}; }
  return { text, data };
}

export async function loginWithAccessToken({ accessToken, origin, store, fetchImpl = fetch }) {
  if (typeof accessToken !== 'string' || !accessToken || accessToken.length > 4096) {
    const err = new Error('accessToken が不正です');
    err.status = 400;
    throw err;
  }
  let identity = null;
  let failure = '';
  // 1) App Studio(App Studio から開いたアプリのトークン)
  try {
    const res = await fetchImpl(APPSTUDIO_LOGIN_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(origin ? { Origin: origin, Referer: origin + '/' } : {}),
      },
      body: JSON.stringify({ accessToken }),
    });
    const { text, data } = await readJson(res);
    if (res.ok && data.user && typeof data.user.uid === 'string' && data.user.uid) {
      identity = { uid: data.user.uid, username: typeof data.user.username === 'string' ? data.user.username : null };
    } else {
      failure = `App Studio: ${res.status} ${(text || '').replace(/\s+/g, ' ').slice(0, 160)}`.trim();
    }
  } catch (e) {
    failure = `App Studio: ${e.message}`;
  }
  // 2) Pi Platform /v2/me(Developer Portal から開いたアプリのトークン)
  if (!identity) {
    try {
      const res = await fetchImpl(PI_ME_URL, { headers: { Authorization: `Bearer ${accessToken}` } });
      const { data } = await readJson(res);
      if (res.ok && typeof data.uid === 'string' && data.uid) {
        identity = { uid: data.uid, username: typeof data.username === 'string' ? data.username : null };
      } else {
        failure += ` / Pi /v2/me: ${res.status}`;
      }
    } catch (e) {
      failure += ` / Pi /v2/me: ${e.message}`;
    }
  }
  if (!identity) {
    const err = new Error(`Pi認証に失敗しました(${failure})`);
    err.status = 401;
    throw err;
  }
  const sessionToken = randomToken();
  await store.createSession(sessionToken, identity.uid, identity.username, SESSION_TTL_MS);
  return { sessionToken, user: { uid: identity.uid, username: identity.username } };
}
