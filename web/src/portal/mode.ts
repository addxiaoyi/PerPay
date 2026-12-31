export function portalMode(): "admin" | "merchant" {
  return document.querySelector('meta[name="perpay-portal"]')?.getAttribute("content") === "merchant" ? "merchant" : "admin";
}
