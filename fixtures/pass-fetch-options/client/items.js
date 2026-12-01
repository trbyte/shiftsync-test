import axios from "axios";

export function listItems(token, controller) {
    return fetch("/api/items", {
        headers: { Authorization: `Bearer ${token}` },
        credentials: "include",
        signal: controller.signal,
    });
}

export function createItem(name, price) {
    return fetch("/api/items", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        mode: "cors",
        body: JSON.stringify({ name, price }),
    });
}

export function listItemsAxios(token) {
    return axios.get("/api/items", { headers: { Authorization: `Bearer ${token}` } });
}

export function createItemAxios(name, price, token) {
    return axios.post("/api/items", { name, price }, { headers: { Authorization: `Bearer ${token}` }, withCredentials: true });
}
