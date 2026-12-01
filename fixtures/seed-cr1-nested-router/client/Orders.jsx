export const list = () => fetch("/api/orders");
export const old = () => fetch("/orders"); // mounted under /api: this path 404s
