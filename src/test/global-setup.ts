export default function setup() {
  if (!process.env["TEST_DATABASE_URL"]) {
    console.warn(
      "\n[integration] TEST_DATABASE_URL is not set — DB/TUS integration tests are skipped. " +
        "Run `TEST_DATABASE_URL=postgresql://user:pass@host:5432/db bun run test:integration` to include them.\n",
    );
  }
}
