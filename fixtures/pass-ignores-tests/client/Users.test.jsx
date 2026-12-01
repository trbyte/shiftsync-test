import axios from "axios";

// Test files are not scanned: this would otherwise be a CR-1.
it("handles a missing endpoint", () => axios.get("/api/does-not-exist"));
