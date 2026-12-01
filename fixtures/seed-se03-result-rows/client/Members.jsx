export async function loadMembers() {
    const res = await fetch("/api/members");
    const members = await res.json();
    // Seeded SE-03 / XR-1: email exists in the schema but the SELECT never projects it.
    return members.map((m) => `${m.fullName} <${m.email}>`);
}
