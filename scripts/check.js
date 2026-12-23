require("dotenv").config({ path: ".env.local" });
const { neon } = require("@neondatabase/serverless");
const sql = neon(process.env.DATABASE_URL);

(async () => {
  const rows = await sql.query(
    `SELECT table_name FROM information_schema.tables WHERE table_schema='public' ORDER BY table_name`
  );
  console.table(rows);
  const teams = await sql.query(`SELECT * FROM teams ORDER BY id`);
  console.table(teams);
  process.exit(0);
})();
