// @vitest-environment happy-dom
import { expect, test } from "vitest";

import { followDraft } from "./draft-motion.js";

test("a live page reveals new blocks once, leaving interactions and the page's own motion alone", async () => {
  document.body.innerHTML =
    "<header><nav><a href=/>Home</a></nav></header><main><h1>Recipes</h1></main>";
  const stop = followDraft(document);
  const title = document.querySelector("h1")!;
  const main = document.querySelector("main")!;

  const add = async (html: string) => {
    main.insertAdjacentHTML("beforeend", html);
    await new Promise((resolve) => setTimeout(resolve, 10));

    return main.lastElementChild!;
  };

  try {
    const entrance = title.getAnimations()[0];

    expect(entrance).toBeDefined();
    window.dispatchEvent(new Event("resize"));
    expect(title.getAnimations()).toEqual([entrance]);
    expect(document.querySelector("nav")!.getAnimations()).toHaveLength(0);
    const feature = await add("<article>Special</article>");

    expect(feature.getAnimations()).toHaveLength(1);
    expect(title.getAnimations()).toEqual([entrance]);

    const row = await add(
      "<section><h2>More</h2><figure>One</figure><figure>Two</figure></section>",
    );

    const [first, second] = row.querySelectorAll("figure");

    const heading = row.querySelector("h2")!.getAnimations()[0]!;
    const card = first!.getAnimations()[0]!;

    expect(Number(heading.effect!.getTiming().duration)).toBeLessThan(
      Number(card.effect!.getTiming().duration),
    );
    expect(row.getAnimations()).toHaveLength(0);
    expect(second!.getAnimations()[0]!.effect!.getTiming().delay).toBeGreaterThan(
      first!.getAnimations()[0]!.effect!.getTiming().delay ?? 0,
    );

    // A long list must not show its tail before its first row.
    const list = await add("<ul>" + "<li>Dish</li>".repeat(50) + "</ul>");

    expect(list.getAnimations()).toHaveLength(1);
    expect(list.querySelector("li")!.getAnimations()).toHaveLength(0);

    const positioned = await add('<section style="transform:rotate(15deg)">Featured</section>');

    expect(positioned.getAnimations()).toHaveLength(1);
    expect(positioned.getAttribute("style")).toContain("rotate(15deg)");
    const moving = document.createElement("section");
    const own = moving.animate({ opacity: [0, 1] }, 1000);
    main.append(moving);
    await add("<style>article {color: red}</style>");
    expect(moving.getAnimations()).toEqual([own]);

    main.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    expect(first!.getAnimations()).toHaveLength(0);
    expect(moving.getAnimations()).toEqual([own]);
    expect((await add("<div>Cart opened</div>")).getAnimations()).toHaveLength(0);
    own.finish();
  } finally {
    stop?.();
    document.body.replaceChildren();
  }
});

test("a complete first save brings in the page together and leaves the author's mask alone", () => {
  document.body.innerHTML = `
    <main>
      <header><a href="#today">Today</a><button>Save</button></header>
      <h1>Recipes</h1><p>Dinner in 20 minutes</p>
      <article><img alt="Pasta"><h2>Spaghetti</h2><a href="#recipe">View</a></article>
      <figure><img alt="Salad"><figcaption>Greens</figcaption></figure>
      <img alt="Logo" style="mask-image:linear-gradient(black, transparent)">
    </main>`;
  const before = document.body.innerHTML;

  const targets = document.querySelectorAll(
    "a, button, h1, p, article, h2, img:not([alt=Logo]), figcaption",
  );

  const photo = document.querySelector("img")!;
  photo.getBoundingClientRect = () => new DOMRect(30, 80, 720, 240);
  const stop = followDraft(document);

  try {
    for (const element of targets)
      expect(element.getAnimations(), element.outerHTML).toHaveLength(1);
    expect(document.querySelector("[alt=Logo]")!.getAnimations()).toHaveLength(0);
    expect(document.body.innerHTML).toBe(before);
  } finally {
    stop?.();
    document.body.replaceChildren();
  }

  for (const element of targets) expect(element.getAnimations()).toHaveLength(0);
});

test("streamed outlines follow visible controls and photos, then clear on resize and handoff", async () => {
  const frame = document.createElement("iframe");
  const layer = document.createElement("div");
  frame.srcdoc =
    '<body><h1 style="font-size:42px;color:red">Dinner<br>menu</h1><img><button>Save</button><button>Below</button>';
  frame.dataset.writing = "Menu";
  document.body.append(frame, layer);
  const doc = frame.contentDocument!;
  const view = frame.contentWindow!;
  // happy-dom has no layout engine or link back to the embedding frame.
  Object.defineProperty(view, "frameElement", { value: frame });
  const photo = doc.querySelector("img")!;
  photo.getBoundingClientRect = () => new DOMRect(30, 80, 720, 240);
  const [save, below] = doc.querySelectorAll("button");
  save!.getBoundingClientRect = () => new DOMRect(50, 360, 80, 32);
  below!.getBoundingClientRect = () => new DOMRect(50, view.innerHeight + 1, 80, 32);

  const stop = followDraft(doc, false, layer);

  try {
    expect(frame.getAnimations()).toHaveLength(1);
    expect(doc.querySelector("h1")!.getAnimations()).toHaveLength(1);
    expect(photo.getAnimations()).toHaveLength(1);
    expect(layer.children).toHaveLength(2);
    const outline = layer.firstElementChild!;
    expect(outline).toMatchObject({
      style: { left: "30px", top: "80px", width: "720px", height: "240px" },
    });
    outline.dispatchEvent(new Event("animationend"));
    expect(outline.isConnected).toBe(false);
    const added = doc.createElement("button");
    added.textContent = "Next";
    added.getBoundingClientRect = () => new DOMRect(160, 360, 80, 32);
    doc.body.append(added);
    await new Promise((resolve) => setTimeout(resolve, 15));
    expect(layer.children).toHaveLength(2);
    expect(added.getAnimations()).toHaveLength(1);
    const caption = doc.createElement("p");
    caption.textContent = "A quick dinner";
    const range = doc.createRange();
    range.getBoundingClientRect = () => new DOMRect(50, 430, 120, 18);
    doc.createRange = () => range;

    const row = doc.createElement("section");
    row.style.backgroundColor = "tomato";
    row.append(caption);
    doc.body.append(row);
    await new Promise((resolve) => setTimeout(resolve, 15));
    expect(layer.lastElementChild).toMatchObject({
      style: { left: "46px", top: "426px", width: "128px", height: "26px" },
    });

    const photos = Array.from({ length: 10 }, (_, index) => {
      const item = doc.createElement("img");
      item.getBoundingClientRect = () => new DOMRect(50 + index * 64, 480, 50, 50);

      return item;
    });

    doc.body.append(...photos);
    await new Promise((resolve) => setTimeout(resolve, 15));
    expect(layer.childElementCount).toBeLessThanOrEqual(8);
    expect(photos.at(-1)!.getAnimations()).toHaveLength(1);
    view.dispatchEvent(new Event("resize"));
    expect(layer.children).toHaveLength(0);
    expect(frame.getAnimations()).toHaveLength(0);
    expect(added.getAnimations()).toHaveLength(0);
    expect(photo.getAnimations()).toHaveLength(0);
    expect(doc.querySelector("h1")!.getAnimations()).toHaveLength(0);
  } finally {
    stop?.();
    layer.remove();
    frame.remove();
  }
});
