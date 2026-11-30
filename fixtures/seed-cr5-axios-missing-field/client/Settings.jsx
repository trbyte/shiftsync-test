import axios from "axios";

export async function loadSettings(setTheme, setTimezone) {
    const { data } = await axios.get("/api/settings");
    setTheme(data.theme);
    // Seeded CR-5: the handler never returns 'timezone'.
    setTimezone(data.timezone);
}
