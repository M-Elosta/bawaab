// Boot. For now (Milestone 0) it only loads and prints the config.
import { ConfigError, formatConfigSummary, parseConfig } from "./config.ts";

try {
  const config = parseConfig(process.env);
  console.log(formatConfigSummary(config));
} catch (err) {
  if (err instanceof ConfigError) {
    console.error(err.message);
    process.exit(1);
  }
  throw err;
}
