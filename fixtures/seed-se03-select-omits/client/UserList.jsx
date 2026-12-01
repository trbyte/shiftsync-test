import axios from "axios";

export async function loadUsers() {
    const { data } = await axios.get("/api/users");
    // Seeded SE-03 / XR-1: created_at exists in the schema but the SELECT never projects it.
    return data.map((u) => ({ name: u.full_name, joined: u.createdAt }));
}
