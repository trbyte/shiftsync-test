import axios from "axios";

export function getItem(id) {
    return fetch(`/api/items/${id}`);
}

export function renameItem(id, name) {
    return fetch(`/api/items/${id}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name }),
    });
}

export function deleteItem(id) {
    return axios.delete(`/api/items/${id}`);
}

export function getOrder(id) {
    return axios.get(`/api/orders/${id}`);
}

export function setOrderStatus(id, status) {
    return axios.patch(`/api/orders/${id}`, { status });
}
