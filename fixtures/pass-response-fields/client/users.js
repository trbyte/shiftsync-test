import axios from "axios";

export async function listUsers() {
    const { data } = await axios.get("/api/users");
    // createdAt <-> created_at: the one place field names are mapped (camelCase / snake_case).
    return data.map((u) => ({ id: u.id, name: u.fullName, email: u.email, joined: u.createdAt }));
}

export function showUser(id, title, sub) {
    return fetch(`/api/users/${id}`)
        .then((r) => r.json())
        .then((user) => {
            title.textContent = user.full_name;
            sub.textContent = user.email;
        });
}

export async function stats() {
    const res = await axios.get("/api/stats");
    return `${res.data.total} / ${res.data.active}`;
}

export async function createUser(fullName, email) {
    const { data } = await axios.post("/api/users", { fullName, email });
    return data.id;
}
