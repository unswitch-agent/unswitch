// Lets a view that has the chat out of sight ask it to show what is waiting for a decision.
const listeners = new Map<string, () => void>();

export function onReviewChat(chatId: string, show: () => void): () => void {
  listeners.set(chatId, show);
  return () => { if (listeners.get(chatId) === show) listeners.delete(chatId); };
}

export const reviewChat = (chatId: string) => listeners.get(chatId)?.();
