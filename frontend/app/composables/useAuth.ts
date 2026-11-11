export interface SessionUser {
  id: string;
  email: string;
  name: string;
  roles: string[];
  permissions: string[];
}

interface AuthResponse {
  accessToken: string;
  user: SessionUser;
}

// The access token lives only in memory; the refresh token is an httpOnly cookie
// scoped to /api/auth, so a page reload silently restores the session via /refresh.
let refreshing: Promise<boolean> | null = null;

export function useAuth() {
  const user = useState<SessionUser | null>('auth.user', () => null);
  const token = useState<string | null>('auth.token', () => null);
  const ready = useState<boolean>('auth.ready', () => false);

  function apply(res: AuthResponse) {
    token.value = res.accessToken;
    user.value = res.user;
  }

  async function login(email: string, password: string) {
    apply(await $fetch<AuthResponse>('/api/auth/login', { method: 'POST', body: { email, password } }));
  }

  /** Single-flight refresh so concurrent 401s don't burn the rotating token. */
  function refresh(): Promise<boolean> {
    if (!refreshing) {
      refreshing = $fetch<AuthResponse>('/api/auth/refresh', { method: 'POST' })
        .then((r) => {
          apply(r);
          return true;
        })
        .catch(() => {
          token.value = null;
          user.value = null;
          return false;
        })
        .finally(() => {
          ready.value = true;
          setTimeout(() => (refreshing = null), 0);
        });
    }
    return refreshing;
  }

  async function logout() {
    await $fetch('/api/auth/logout', { method: 'POST' }).catch(() => {});
    token.value = null;
    user.value = null;
    await navigateTo('/login');
  }

  const can = (...perms: string[]) => !!user.value && perms.every((p) => user.value!.permissions.includes(p));

  return { user, token, ready, login, refresh, logout, can };
}
