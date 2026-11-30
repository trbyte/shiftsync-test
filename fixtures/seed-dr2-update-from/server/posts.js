const pool = require("./db");
async function rename(id, title) {
    // "titel" is not a column of the UPDATE target posts.
    await pool.query("UPDATE posts SET titel = $1 FROM users u WHERE posts.user_id = u.id AND posts.id = $2", [title, id]);
}
module.exports = { rename };
