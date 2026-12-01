export const ping = () => fetch("/api/health", { method: "POST" });
