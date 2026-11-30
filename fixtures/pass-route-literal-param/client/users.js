import axios from "axios";

export function getFive() {
    return fetch("/api/users/5");
}

export function getBySlug() {
    return axios.get("/api/users/abc-123");
}

export function remove(user) {
    return fetch(`/api/users/${user.id}`, { method: "DELETE" });
}
