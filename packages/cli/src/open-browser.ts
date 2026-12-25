import { spawn } from "node:child_process";

export async function openBrowser(url: string): Promise<void> {
  const command =
    process.platform === "darwin" ? "open" : process.platform === "win32" ? "start" : "xdg-open";

  try {
    const opener = spawn(command, [url], { detached: true, stdio: "ignore" });
    opener.on("error", () => {});
    opener.unref();
  } catch {}
}
