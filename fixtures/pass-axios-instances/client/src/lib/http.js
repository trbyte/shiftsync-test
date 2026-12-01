// A hand-written wrapper, not an axios instance.
export default { get: (url) => window.fetch("/proxy" + url) };
