// @ts-check
// Client for the elevated registry service (loopback only, shared secret).
// The agent never writes the registry itself.

export class RegistryClient {
  /**
   * @param {number} port
   * @param {string} secret
   */
  constructor(port, secret) {
    this.base = `http://127.0.0.1:${port}`;
    this.secret = secret;
  }

  /**
   * @param {string} method
   * @param {string} path
   * @param {unknown} [body]
   */
  async #call(method, path, body) {
    /** @type {Response} */
    let res;
    try {
      res = await fetch(this.base + path, {
        method,
        headers: { 'X-Service-Secret': this.secret, ...(body ? { 'Content-Type': 'application/json' } : {}) },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(8000),
      });
    } catch {
      throw Object.assign(new Error('registry service unavailable'), { status: 503 });
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw Object.assign(new Error(data.error || `registry service error ${res.status}`), { status: res.status });
    return data;
  }

  users() {
    return this.#call('GET', '/v1/users');
  }

  /**
   * @param {string} user
   * @param {'user' | 'machine'} scope
   */
  getIncognito(user, scope) {
    return this.#call('GET', `/v1/incognito?user=${encodeURIComponent(user)}&scope=${scope}`);
  }

  /**
   * @param {string} user
   * @param {'user' | 'machine'} scope
   * @param {boolean} disabled
   */
  setIncognito(user, scope, disabled) {
    return this.#call('PUT', '/v1/incognito', { user, scope, disabled });
  }
}
