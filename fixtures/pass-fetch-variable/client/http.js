import axios from "axios";

// Generic wrappers: the URL is a parameter, so it cannot be resolved statically (D3 skip-with-note).
export async function request(url, options) {
    const res = await fetch(url, options);
    return res.json();
}

export function send(config) {
    return axios(config);
}
