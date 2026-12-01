export async function loadProfile(setName, setAvatar) {
    const res = await fetch("/api/profile");
    const data = await res.json();
    setName(data.fullName);
    // Seeded CR-5: the handler never returns 'avatar'.
    setAvatar(data.avatar);
}
