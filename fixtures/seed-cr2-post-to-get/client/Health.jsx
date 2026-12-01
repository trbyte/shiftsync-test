export function ping() {
    // Seeded CR-2: /api/health is GET-only.
    return fetch("/api/health", { method: "POST" });
}
