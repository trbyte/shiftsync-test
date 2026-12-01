import axios from "axios";

export async function login(email) {
    // Seeded CR-4: the handler rejects requests without 'password' (400), and the frontend never sends it.
    const { data } = await axios.post("/api/login", { email });
    return data.token;
}
