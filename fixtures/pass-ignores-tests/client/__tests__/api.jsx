import axios from "axios";

// Files under __tests__/ are not scanned either.
it("mocks", () => axios.get("/api/also-missing"));
