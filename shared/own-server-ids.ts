// Kept apart from the rules in own-server.ts, because the page needs only this much when it starts.

/**
 * One provider for each server, so each has its own key, models and permissions.
 * Providers are fixed when Unswitch starts, which is why there is a limit.
 */
export const OWN_SERVER_IDS = ["openai-compatible", ...[2, 3, 4, 5, 6, 7, 8].map(n => `openai-compatible-${n}`)] as const;
export const isOwnServer = (providerId: string): boolean => (OWN_SERVER_IDS as readonly string[]).includes(providerId);
