// Game screenshot over the 3D view, to compare the viewer with the game pixel by pixel.
// The camera FOV is vertical, so a screenshot scaled to the view height frames the same scene (if the game used
// the same FOV); it is centred horizontally. Modes: blend (transparency), difference (equal pixels turn black),
// split (game on the left of the line, viewer on the right). Purely an overlay – rendering is untouched.

export function setupShotCompare() {
  const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
  const img = $<HTMLImageElement>("shot");
  const file = $<HTMLInputElement>("shotFile");
  const mode = $<HTMLSelectElement>("shotMode");
  const amount = $<HTMLInputElement>("shotAmount");
  const clear = $<HTMLButtonElement>("shotClear");
  let url: string | null = null;

  const apply = () => {
    const a = Number(amount.value);
    img.style.mixBlendMode = mode.value === "diff" ? "difference" : "normal";
    img.style.opacity = mode.value === "blend" ? String(a) : "1";
    img.style.clipPath = mode.value === "split" ? `inset(0 ${((1 - a) * 100).toFixed(1)}% 0 0)` : "none";
  };
  const show = (blob: Blob) => {
    if (url) URL.revokeObjectURL(url);
    url = URL.createObjectURL(blob);
    img.src = url;
    img.hidden = false;
    clear.disabled = false;
    apply();
  };

  file.addEventListener("change", () => {
    const f = file.files?.[0];
    if (f) show(f);
  });
  // Ctrl+V with an image in the clipboard (text pastes into inputs stay untouched)
  window.addEventListener("paste", (e) => {
    const item = [...(e.clipboardData?.items ?? [])].find((i) => i.type.startsWith("image/"));
    const f = item?.getAsFile();
    if (!f) return;
    e.preventDefault();
    show(f);
  });
  mode.addEventListener("change", apply);
  amount.addEventListener("input", apply);
  clear.addEventListener("click", () => {
    if (url) URL.revokeObjectURL(url);
    url = null;
    img.removeAttribute("src");
    img.hidden = true;
    clear.disabled = true;
    file.value = "";
  });
}
