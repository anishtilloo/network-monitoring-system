declare module '#app' {
  interface PageMeta {
    /** Permission(s) required to view the page */
    permission?: string | string[];
    public?: boolean;
  }
}

export default defineNuxtRouteMiddleware(async (to) => {
  const auth = useAuth();

  // First navigation after a reload: try to restore the session from the refresh cookie
  if (!auth.ready.value) await auth.refresh();

  if (to.meta.public) {
    if (auth.user.value && to.path === '/login') return navigateTo('/');
    return;
  }
  if (!auth.user.value) return navigateTo({ path: '/login', query: to.fullPath !== '/' ? { next: to.fullPath } : {} });

  const needed = to.meta.permission;
  if (needed) {
    const list = Array.isArray(needed) ? needed : [needed];
    if (!auth.can(...list)) {
      // Fall back to the first page this user is allowed to see
      if (to.path !== '/devices' && auth.can('devices:read')) return navigateTo('/devices');
      throw createError({ statusCode: 403, statusMessage: 'You do not have access to this page' });
    }
  }
});
