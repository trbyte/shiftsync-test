const opts: RequestInit = { method: "DELETE" };
const defaults = { headers: { "Content-Type": "application/json" } };
export const head = () => fetch("/api/items", { method: "HEAD" });
export const preflight = () => fetch("/api/items", { method: "OPTIONS" });
export const remove = () => fetch("/api/items/1", opts);
export const create = () => fetch("/api/items", { ...defaults, method: "POST" });
export const cast = () => fetch("/api/items", { method: "POST" } as RequestInit);
export const dynamic = (method: string) => fetch("/api/items", { method });
export const spread = () => fetch("/api/items", { ...defaults });
