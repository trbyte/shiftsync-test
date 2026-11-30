import axios from "axios";

export async function loadItems() {
    const res = await fetch("/api/items");
    return res.json();
}

export function addItem(name) {
    return axios.post("/api/items", { name });
}
