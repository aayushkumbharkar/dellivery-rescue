/** Runs the project's Wrangler for the browser tests. Started through Node, because Windows cannot spawn `npx`. */
import { execFileSync, spawn, type ChildProcess } from "node:child_process";

const WRANGLER = "node_modules/wrangler/bin/wrangler.js";
const windows = process.platform === "win32";

export const runWrangler = (args: string[]): void => void execFileSync(process.execPath, [WRANGLER, ...args], { stdio: "ignore", env: { ...process.env, CI: "1" } });

/** Own process group (process tree on Windows), so stopWrangler stops exactly what was started here. */
export const startWrangler = (args: string[]): ChildProcess => spawn(process.execPath, [WRANGLER, ...args], { stdio: "ignore", detached: !windows, windowsHide: true });

export function stopWrangler(p: ChildProcess | undefined): void {
  if (!p?.pid || p.exitCode !== null) return;
  if (windows) execFileSync("taskkill", ["/PID", String(p.pid), "/T", "/F"], { stdio: "ignore" });
  else process.kill(-p.pid, "SIGTERM");
}
