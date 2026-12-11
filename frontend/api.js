let sessionToken = '';

export function getToken() {
  return sessionToken;
}

export function setToken(token) {
  sessionToken = String(token || '');
}

export function clearToken() {
  sessionToken = '';
}

export function getAuthHeaders() {
  return sessionToken ? { Authorization: `Bearer ${sessionToken}` } : {};
}

export function createApiClient(options = {}) {
  const onUnauthorized = typeof options.onUnauthorized === 'function' ? options.onUnauthorized : () => {};

  return async function api(path, fetchOptions = {}) {
    const isForm = fetchOptions.body instanceof FormData;
    const headers = Object.assign(
      { 'X-Requested-With': 'XMLHttpRequest' },
      isForm ? {} : { 'Content-Type': 'application/json' },
      fetchOptions.headers || {}
    );
    if (sessionToken) {
      headers['Authorization'] = `Bearer ${sessionToken}`;
    }
    const res = await fetch(
      path,
      Object.assign({}, fetchOptions, {
        headers,
        credentials: 'same-origin',
      })
    );
    let data = null;
    try {
      data = await res.json();
    } catch {
      data = null;
    }
    if (!res.ok) {
      if (res.status === 401 && !path.startsWith('/auth/login')) {
        onUnauthorized();
      }
      const err = new Error((data && (data.detail || data.error || data.message)) || `Ошибка ${res.status}`);
      err.data = data;
      err.status = res.status;
      throw err;
    }
    return data;
  };
}
