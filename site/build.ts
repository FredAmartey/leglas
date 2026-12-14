import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { parseChangelog, renderPage } from "./changelog.ts";
import { loadAssets } from "./chrome.ts";
import { docsPath, loadDocs, renderDoc } from "./docs.ts";
import { CAPTURES, renderHome } from "./home.ts";
import { releasesIndex } from "./release-notes.ts";

export function buildSite(root: string, out: string): string[] {
  const assets = loadAssets(root);
  const markdown = readFileSync(join(root, "CHANGELOG.md"), "utf8");
  const changelog = parseChangelog(markdown);

  mkdirSync(join(out, "changelog"), { recursive: true });
  mkdirSync(join(out, "assets"), { recursive: true });
  const written: string[] = [];

  const write = (path: string, text: string): void => {
    writeFileSync(join(out, path), text);
    written.push(join(out, path));
  };

  write("index.html", renderHome(assets));
  write(join("changelog", "index.html"), renderPage(changelog, assets));
  write("releases.json", `${JSON.stringify(releasesIndex(markdown), null, 2)}\n`);
  const pages = loadDocs(root);

  for (const page of pages) {
    const path = docsPath(page.slug);
    mkdirSync(join(out, dirname(path)), { recursive: true });
    write(path, renderDoc(page, pages, assets));
  }

  for (const capture of CAPTURES) {
    copyFileSync(
      join(root, ".github", "assets", "screenshots", capture),
      join(out, "assets", capture),
    );
    written.push(join(out, "assets", capture));
  }

  return written;
}

if (import.meta.main) {
  const root = join(import.meta.dirname, "..");

  for (const path of buildSite(root, join(root, "dist", "site"))) {
    process.stdout.write(`${path}\n`);
  }
}
