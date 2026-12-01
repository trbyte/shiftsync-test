import axios from "axios";

// Config objects without `data` are not payloads: headers, params, auth, signal.
export const removeItem = (id, token) =>
    axios.delete(`/api/items/${id}`, { headers: { Authorization: `Bearer ${token}` } });
export const searchItems = (q) => axios.get("/api/items", { params: { q }, headers: { Accept: "application/json" } });
const opts = { withCredentials: true };
export const purgeItems = () => axios.delete("/api/items", opts);
export const removeViaFetch = (id) => fetch(`/api/items/${id}`, { method: "DELETE" });
