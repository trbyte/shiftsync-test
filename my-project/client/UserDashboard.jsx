import React, { useEffect, useState } from "react";
import axios from "axios";

export function UserDashboard({ userId }) {
    const [users, setUsers] = useState([]);

    useEffect(() => {
        // 1. Valid handshake call: GET /api/users
        fetch("/api/users")
            .then((res) => res.json())
            .then((data) => setUsers(data));

        // 2. Valid handshake call with template literal parameter: GET /api/users/:id
        axios.get(`/api/users/${userId}`);

        // 3. Seeded CR-1: Endpoint existence (404) — no backend route for /api/ghosts
        // fetch("/api/ghosts");

        // 4. Seeded CR-2: HTTP method parity — route /api/health declared as GET, frontend calls POST
        fetch("/api/health", {
            method: "GET",
            headers: { "Content-Type": "application/json" },
            // body: JSON.stringify({ ping: true }),
        });

        // 5. Seeded CR-3: Route parameter drift — backend route is /api/users/:id, but frontend sends extra segment
        axios.get(`/api/users/${userId}/profile`);

        // 6. Seeded XR-1: Transitive Traceability Drift — React sends user_name, DB column is name
        axios.put(`/api/users/${userId}`, {
            name: "Jane Doe",
        });

        // 7. Seeded CR-5: Response Payload Drift — React expects fullName, route returns name
        async function loadProfile() {
            const { fullName } = await axios.get(`/api/users/${userId}`);
            console.log(fullName);
        }
        loadProfile();

        // 8. Seeded D3: Skip-with-note (variable indirection)
        const dynamicEndpoint = window.location.pathname;
        fetch(dynamicEndpoint);
    }, [userId]);

    return (
        <div>
            <h1>User Dashboard</h1>
        </div>
    );
}
