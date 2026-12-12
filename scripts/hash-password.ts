// npm run hash-password
// Asks for a password (twice, without showing it) and prints the hash to put in
// .env as USER_PASSWORD_HASH or AGENT_PASSWORD_HASH. The password itself is never stored.
// Also works with the password piped in: echo 'secret' | npm run hash-password --silent
import { hashPassword } from "../src/web/auth.ts";

async function readHidden(prompt: string): Promise<string> {
  const stdin = process.stdin;
  if (!stdin.isTTY) {
    // Piped input: read the first line.
    let data = "";
    for await (const chunk of stdin) data += chunk;
    return data.split(/\r?\n/)[0] ?? "";
  }
  process.stdout.write(prompt);
  stdin.setRawMode(true);
  stdin.resume();
  stdin.setEncoding("utf8");
  return new Promise((resolve) => {
    let value = "";
    const onData = (ch: string) => {
      if (ch === "\r" || ch === "\n") {
        stdin.setRawMode(false);
        stdin.pause();
        stdin.off("data", onData);
        process.stdout.write("\n");
        resolve(value);
      } else if (ch === "\u0003") {
        process.stdout.write("\n");
        process.exit(130); // Ctrl+C
      } else if (ch === "\u007f" || ch === "\b") {
        value = value.slice(0, -1);
      } else {
        value += ch;
      }
    };
    stdin.on("data", onData);
  });
}

const password = await readHidden("Password: ");
if (password.length < 10) {
  console.error("Use at least 10 characters.");
  process.exit(1);
}
if (process.stdin.isTTY) {
  const again = await readHidden("Again: ");
  if (again !== password) {
    console.error("The two passwords don't match.");
    process.exit(1);
  }
}
console.log("\nPut this line in .env as USER_PASSWORD_HASH=... (the user login) or AGENT_PASSWORD_HASH=... (the AI agent login):\n");
console.log(hashPassword(password));
