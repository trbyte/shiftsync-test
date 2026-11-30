import { Pool, type QueryResult } from "pg";

declare global {
    var dbReady: boolean | undefined;
}

const pool: Pool = new Pool({ connectionString: process.env.DATABASE_URL! });
export type Rows<T> = QueryResult<T>["rows"];
export default pool;
