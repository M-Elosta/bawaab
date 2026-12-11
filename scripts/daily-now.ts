// npm run daily-now
// Asks the running bot to run the daily job now (it checks once a minute),
// then waits for it to finish and prints the result. It does not open its
// own WhatsApp connection, because two connections on one login kick each other out.
import { openDb } from "../src/db/connection.ts";
import { Repo } from "../src/db/queries.ts";
import { DB_PATH } from "../src/paths.ts";

const repo = new Repo(openDb(DB_PATH));
const before = repo.getMeta("last_daily_run_at");
repo.setMeta("daily_run_requested", new Date().toISOString());
console.log("Asked the bot to run the daily job. Waiting (it checks once a minute)...");

const deadline = Date.now() + 3 * 60_000;
while (Date.now() < deadline) {
  await new Promise((r) => setTimeout(r, 2_000));
  const after = repo.getMeta("last_daily_run_at");
  if (after && after !== before && !repo.getMeta("daily_run_requested")) {
    console.log("Done:");
    console.log(JSON.stringify(JSON.parse(repo.getMeta("last_daily_result") ?? "{}"), null, 2));
    process.exit(0);
  }
}
console.log("The bot did not pick it up within 3 minutes. Is it running and connected to WhatsApp?");
console.log("The request stays saved: the bot will run the job as soon as it is running and connected.");
process.exit(1);
