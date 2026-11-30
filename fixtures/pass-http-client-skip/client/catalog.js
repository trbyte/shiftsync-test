import api from "./api";
import { createClient } from "./client";

const apiClient = createClient();

// Calls through a project-specific HTTP wrapper: not fetch/axios, so not validated, but noted (D3).
export function listUsers() {
    return api.get("/users");
}

export function addItem(item) {
    return apiClient.post(`/items`, { name: item.name });
}

// Look like .get() calls but are not HTTP: must produce no note.
export function lookups(key, searchParams) {
    const cached = new Map().get(key);
    const query = searchParams.get("q");
    return { cached, query };
}
