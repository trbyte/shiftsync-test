export async function userEmail(id) {
    const res = await fetch(`/api/users/${id}`);
    const user = await res.json();
    return user.email;
}
