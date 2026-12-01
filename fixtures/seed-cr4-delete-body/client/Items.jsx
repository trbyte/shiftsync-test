import axios from "axios";

// Run E5: axios.delete carries a body only through config.data. Both sends a payload on DELETE.
export const removeItem = (id) => axios.delete(`/api/items/${id}`, { data: { reason: "duplicate" } });

const purgeConfig = { data: { force: true } };
export const purgeItems = () => axios.delete("/api/items", purgeConfig);
