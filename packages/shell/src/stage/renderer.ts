type Arrival = { target: Element; style: CSSStyleDeclaration };

const photos = "img,video,picture,canvas";

const controls = "button,input,textarea,select";

const copy = "h1,h2,h3,h4,h5,h6,p,li,figcaption,blockquote,pre";

const candidates = [photos, controls, copy].join(",");

function locate(target: Element, style: CSSStyleDeclaration) {
  if (!target.matches(candidates)) return;
  const photo = target.matches(photos);
  const text = target.matches(copy);
  const range = target.ownerDocument.createRange();
  range.selectNodeContents(target);
  const rect = text ? range.getBoundingClientRect() : target.getBoundingClientRect();
  const view = target.ownerDocument.defaultView;

  if (
    !view ||
    rect.width < 18 ||
    rect.height < 8 ||
    rect.top >= view.innerHeight ||
    rect.bottom <= 0 ||
    rect.right <= 0 ||
    rect.left >= view.innerWidth
  )
    return;

  return { rect, photo, text, radius: style.borderRadius };
}

type Bounds = NonNullable<ReturnType<typeof locate>>;

function outline(layer: HTMLElement, box: Bounds) {
  const { rect, photo, text, radius } = box;
  const extra = text ? 4 : 0;
  const edge = document.createElement("div");
  edge.className = photo ? "photo-edge" : "element-edge";
  Object.assign(edge.style, {
    left: rect.left - extra + "px",
    top: rect.top - extra + "px",
    width: rect.width + 2 * extra + "px",
    height: rect.height + 2 * extra + "px",
    borderRadius: text ? "4px" : radius,
  });
  edge.onanimationend = () => edge.remove();
  layer.append(edge);
}

export function markArrivals(layer: HTMLElement, targets: Arrival[], initial: boolean) {
  for (const { target, style } of targets) {
    if (layer.childElementCount >= 8) break;
    const box = locate(target, style);

    if (!box || (box.text && (initial || box.rect.height >= 36))) continue;
    outline(layer, box);
  }
}
