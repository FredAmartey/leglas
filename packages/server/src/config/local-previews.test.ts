import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmdirSync,
  writeFileSync,
  mkdirSync,
} from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";

import {
  LOCAL_PREVIEWS_PATH,
  addLocalPreview,
  dropLocalPreviews,
  readLocalPreviews,
  restoreExploration,
} from "./local-previews.js";
import type { Preview } from "./config.js";

import { type JsonRecord } from "../json.js";

function scratch(): string {
  return mkdtempSync(join(tmpdir(), "leglas-local-"));
}

function seed(dir: string, contents: string): void {
  mkdirSync(join(dir, ".leglas"), { recursive: true });
  writeFileSync(join(dir, LOCAL_PREVIEWS_PATH), contents);
}

const shared: Preview[] = [{ title: "Current", url: "/", note: undefined, tags: [] }];

describe("a variant's origin", () => {
  test("survives the round trip, so the rail can say where a direction came from", async () => {
    const dir = scratch();

    const outcome = await addLocalPreview(
      dir,
      {
        title: "Softer pouch",
        url: "/?v-hero=softer",
        basedOn: "Current",
        askedFor: "the pouch looks fake when it turns",
      },
      shared,
    );

    expect(outcome.ok).toBe(true);

    const result = await readLocalPreviews(dir);
    expect(result.previews[0]).toMatchObject({
      askedFor: "the pouch looks fake when it turns",
      basedOn: "Current",
      title: "Softer pouch",
    });
  });

  test("an entry with no origin stays clean rather than carrying empty fields", async () => {
    const dir = scratch();
    await addLocalPreview(dir, { title: "Ledger", url: "/?v-hero=ledger" }, shared);

    const stored: {
      previews: JsonRecord[];
    } = JSON.parse(readFileSync(join(dir, LOCAL_PREVIEWS_PATH), "utf8"));

    expect(stored.previews[0]).not.toHaveProperty("askedFor");
    expect(stored.previews[0]).not.toHaveProperty("basedOn");
  });

  test("refuses an ask that is not a change request", async () => {
    const dir = scratch();
    seed(dir, JSON.stringify({ previews: [{ title: "Aurora", url: "/", askedFor: "  " }] }));

    const result = await readLocalPreviews(dir);
    expect(result.errors.join(" ")).toContain("askedFor");
  });
});

test("a clear and registrations can overlap without losing either operation", async () => {
  const dir = scratch();

  await addLocalPreview(dir, { title: "Old draft", url: "/?draft=old" }, shared);

  const [cleared, first, second] = await Promise.all([
    dropLocalPreviews(dir, ["Old draft"]),
    addLocalPreview(dir, { title: "New draft", url: "/?draft=new" }, shared),
    addLocalPreview(dir, { title: "Other draft", url: "/?draft=other" }, shared),
  ]);

  expect(cleared).toBe(1);
  expect(first.ok && second.ok).toBe(true);
  expect((await readLocalPreviews(dir)).previews.map((preview) => preview.title).sort()).toEqual([
    "New draft",
    "Other draft",
  ]);
});

describe("readLocalPreviews", () => {
  test("returns nothing when the project has never added one", async () => {
    const result = await readLocalPreviews(scratch());

    expect(result.previews).toEqual([]);
    expect(result.errors).toEqual([]);
  });

  test("reads previews that were added locally, marked local so the interface can tell them apart", async () => {
    const dir = scratch();
    seed(dir, JSON.stringify({ previews: [{ title: "Aurora", url: "/?v-hero=aurora" }] }));

    const result = await readLocalPreviews(dir);

    expect(result.previews).toHaveLength(1);
    expect(result.previews[0]?.title).toBe("Aurora");
    expect(result.previews[0]?.local).toBe(true);
  });

  test("reports a corrupt file instead of losing the whole rail", async () => {
    const dir = scratch();
    seed(dir, "{not json");

    const result = await readLocalPreviews(dir);

    expect(result.previews).toEqual([]);
    expect(result.errors.join(" ")).toContain("previews.json");
  });

  test("reports a registry that exists but cannot be read", async () => {
    const dir = scratch();
    mkdirSync(join(dir, LOCAL_PREVIEWS_PATH), { recursive: true });

    const result = await readLocalPreviews(dir);

    expect(result.previews).toEqual([]);
    expect(result.errors.join(" ")).toContain("could not be read");
    expect(result.errors.join(" ")).not.toContain(dir);
  });

  test("validates entries the same way the config is validated", async () => {
    const dir = scratch();
    seed(dir, JSON.stringify({ previews: [{ url: "/no-title" }] }));

    const result = await readLocalPreviews(dir);

    expect(result.errors.join(" ")).toContain("title");
  });
});

describe("addLocalPreview", () => {
  test("keeps every acknowledged change when writers race for the same registry", async () => {
    const dir = scratch();
    await addLocalPreview(dir, { title: "Old", url: "/old" }, shared);

    const [removed, ...added] = await Promise.all([
      dropLocalPreviews(dir, ["Old"]),
      addLocalPreview(dir, { title: "Aurora", file: "aurora.html" }, shared),
      addLocalPreview(dir, { title: "Dusk", url: "/a" }, shared),
      addLocalPreview(dir, { title: "Dusk", url: "/b" }, shared),
    ]);

    expect(removed).toBe(1);
    expect(added.filter((result) => result.ok)).toHaveLength(2);
    expect(added.find((result) => !result.ok)?.error).toContain("already exists");
    const { previews } = await readLocalPreviews(dir);
    expect(previews.map(({ title }) => title).sort()).toEqual(["Aurora", "Dusk"]);
    expect(previews.find(({ title }) => title === "Dusk")?.url).toBe(added[1]?.ok ? "/a" : "/b");
  });

  test("lands directions in the order they were added once another process lets go", async () => {
    const dir = scratch();
    const lock = join(dir, `${LOCAL_PREVIEWS_PATH}.lock`);
    mkdirSync(lock, { recursive: true });
    const add = (title: string) => addLocalPreview(dir, { title, url: "/" }, shared);

    const waiting = ["Aurora", "Dusk", "Ledger", "Pouch"].map(add);
    await new Promise((settle) => setTimeout(settle, 100));
    expect(existsSync(join(dir, LOCAL_PREVIEWS_PATH))).toBe(false);

    rmdirSync(lock);
    await Promise.all([...waiting, add("Last")]);

    expect((await readLocalPreviews(dir)).previews.map(({ title }) => title)).toEqual([
      "Aurora",
      "Dusk",
      "Ledger",
      "Pouch",
      "Last",
    ]);
  });

  test("keeps adding after a change ahead of it fails", async () => {
    const dir = scratch();

    const [restored, ...added] = await Promise.allSettled([
      restoreExploration(dir, ".leglas/recovery/missing", shared),
      addLocalPreview(dir, { title: "Aurora", url: "/?a" }, shared),
      addLocalPreview(dir, { title: "Dusk", url: "/?b" }, shared),
    ]);

    expect(restored.status).toBe("rejected");
    expect(added.map(({ status }) => status)).toEqual(["fulfilled", "fulfilled"]);
    expect((await readLocalPreviews(dir)).previews).toHaveLength(2);
  });

  test("appends rather than replacing what is already there", async () => {
    const dir = scratch();
    await addLocalPreview(dir, { title: "Aurora", url: "/?a" }, shared);
    await addLocalPreview(dir, { title: "Dusk", url: "/?b" }, shared);

    const titles = (await readLocalPreviews(dir)).previews.map((preview) => preview.title);

    expect(titles).toEqual(["Aurora", "Dusk"]);
  });

  test("refuses a title the shared config already uses, which the rail could not tell apart", async () => {
    const dir = scratch();

    const outcome = await addLocalPreview(dir, { title: "Current", url: "/?x" }, shared);

    expect(outcome.ok).toBe(false);
    expect(outcome.error).toContain("Current");
  });

  test("refuses a title already added locally", async () => {
    const dir = scratch();
    await addLocalPreview(dir, { title: "Aurora", url: "/?a" }, shared);

    const outcome = await addLocalPreview(dir, { title: "Aurora", url: "/?b" }, shared);

    expect(outcome.ok).toBe(false);
  });

  test("keeps the note and tags it was given", async () => {
    const dir = scratch();
    await addLocalPreview(
      dir,
      { title: "Aurora", url: "/?a", note: "Warm gradient.", tags: ["Hero"] },
      shared,
    );

    const preview = (await readLocalPreviews(dir)).previews[0];

    expect(preview?.note).toBe("Warm gradient.");
    expect(preview?.tags).toEqual(["Hero"]);
  });

  test("writes readable json, since a human may well open it", async () => {
    const dir = scratch();
    await addLocalPreview(dir, { title: "Aurora", url: "/?a" }, shared);

    expect(readFileSync(join(dir, LOCAL_PREVIEWS_PATH), "utf8")).toContain("\n  ");
  });
});

describe("branch-backed local previews", () => {
  test("stores the branch, so a routed direction can be registered without config edits", async () => {
    const dir = scratch();

    const outcome = await addLocalPreview(
      dir,
      { title: "Calm hero", url: "/", branch: "leglas/calm-hero" },
      shared,
    );

    expect(outcome.ok).toBe(true);
    const written = JSON.parse(readFileSync(join(dir, LOCAL_PREVIEWS_PATH), "utf8"));
    expect(written.previews[0].branch).toBe("leglas/calm-hero");
  });

  test("reads back without demanding devCommand, which lives in the shared config", async () => {
    const dir = scratch();
    seed(dir, JSON.stringify({ previews: [{ title: "PR", url: "/", branch: "main" }] }));

    const result = await readLocalPreviews(dir);

    expect(result.errors).toEqual([]);
    expect(result.previews[0]?.branch).toBe("main");
  });

  test("still refuses a branch name that could escape a path", async () => {
    const outcome = await addLocalPreview(
      scratch(),
      { title: "Bad", url: "/", branch: "../../etc" },
      shared,
    );

    expect(outcome.ok).toBe(false);
    expect(outcome.error).toContain("branch");
  });
});

describe("file-backed local previews", () => {
  test("stores the file and no url, and reads back cleanly", async () => {
    const dir = scratch();

    const outcome = await addLocalPreview(
      dir,
      { title: "Aurora", file: ".leglas/pages/aurora.html" },
      shared,
    );

    expect(outcome.ok).toBe(true);
    const result = await readLocalPreviews(dir);
    expect(result.errors).toEqual([]);
    expect(result.previews[0]?.file).toBe(".leglas/pages/aurora.html");
  });

  test("survives a second add: the filled-in empty url must not round-trip", async () => {
    const dir = scratch();
    await addLocalPreview(dir, { title: "Aurora", file: ".leglas/pages/aurora.html" }, shared);

    const outcome = await addLocalPreview(dir, { title: "Ember", url: "/?v-hero=ember" }, shared);

    expect(outcome.ok).toBe(true);
    const written = JSON.parse(readFileSync(join(dir, LOCAL_PREVIEWS_PATH), "utf8"));
    expect(written.previews[0]).not.toHaveProperty("url");
    const result = await readLocalPreviews(dir);
    expect(result.errors).toEqual([]);
    expect(result.previews).toHaveLength(2);
  });

  test("refuses a file that could escape the project", async () => {
    const outcome = await addLocalPreview(
      scratch(),
      { title: "Bad", file: "../../outside.html" },
      shared,
    );

    expect(outcome.ok).toBe(false);
    expect(outcome.error).toContain("file");
  });
});

test("a reader never sees the registry half written while directions come and go", async () => {
  const dir = scratch();
  const path = join(dir, LOCAL_PREVIEWS_PATH);
  let writing = true;
  let torn = 0;

  const reader = (async () => {
    while (writing) {
      const raw = await readFile(path, "utf8").catch(() => null);

      try {
        if (raw !== null) JSON.parse(raw);
      } catch {
        torn += 1;
      }
    }
  })();

  for (let index = 0; index < 100; index += 1) {
    await addLocalPreview(dir, { title: `Direction ${index}`, url: `/?v=${index}` }, []);

    if (index % 3 === 0) await dropLocalPreviews(dir, [`Direction ${index}`]);
  }

  writing = false;
  await reader;

  expect(torn).toBe(0);
});
