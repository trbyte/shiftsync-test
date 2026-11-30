import axios from "axios";

export function removeItem(id) {
    // Seeded CR-2: /api/items/:id only accepts PUT.
    return axios.delete(`/api/items/${id}`);
}
