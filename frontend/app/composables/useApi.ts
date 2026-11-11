type FetchOpts = Parameters<typeof $fetch>[1];

/** Authenticated fetch: attaches the bearer token, refreshes once on 401, then retries. */
export function useApi() {
  const auth = useAuth();

  async function api<T = any>(url: string, opts: FetchOpts = {}): Promise<T> {
    const call = () =>
      $fetch<T>(url, {
        ...opts,
        headers: { ...(opts?.headers as Record<string, string>), Authorization: `Bearer ${auth.token.value ?? ''}` },
      } as any) as Promise<T>;
    try {
      return await call();
    } catch (err: any) {
      if (err?.response?.status === 401 && (await auth.refresh())) return call();
      if (err?.response?.status === 401) await navigateTo('/login');
      throw err;
    }
  }
  return api;
}

/** Pull a human-readable message out of an API error. */
export function apiError(err: any): string {
  const data = err?.data ?? err?.response?._data;
  if (data?.details && typeof data.details === 'object' && !Array.isArray(data.details)) {
    const first = Object.entries(data.details as Record<string, string[]>).find(([, v]) => Array.isArray(v) && v.length);
    if (first) return `${data.error}: ${first[0]} — ${first[1][0]}`;
  }
  return data?.error ?? err?.message ?? 'Something went wrong';
}
