import { useEffect, useRef, useState } from "react";

type TaxQrCodeProps = { image: string; label: string };

// Decode the provider's inline image locally. The admin CSP only permits same-origin image URLs.
async function decodeTaxQr(image: string) {
  const encoded = image.replace(/^data:image\/(?:png|jpeg|webp);base64,/i, "");
  const bytes = Uint8Array.from(atob(encoded), character => character.charCodeAt(0));
  return createImageBitmap(new Blob([bytes]));
}

export function TaxQrCode({ image, label }: TaxQrCodeProps) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [state, setState] = useState<"loading" | "ready" | "failed">("loading");

  useEffect(() => {
    let active = true;
    setState("loading");
    async function draw() {
      const bitmap = await decodeTaxQr(image);
      try {
        const target = canvas.current;
        if (!active || !target) return;
        const context = target.getContext("2d");
        if (!context) throw new Error("Canvas unavailable");
        target.width = bitmap.width;
        target.height = bitmap.height;
        context.drawImage(bitmap, 0, 0);
        setState("ready");
      } finally {
        bitmap.close();
      }
    }
    void draw().catch(() => {
      if (active) setState("failed");
    });
    return () => { active = false; };
  }, [image]);

  return <>
    <canvas ref={canvas} role="img" aria-label={label} hidden={state !== "ready"}
      className="size-64 max-w-full rounded-md border bg-white p-2 object-contain" />
    {state === "loading" && <p role="status">正在加载二维码…</p>}
    {state === "failed" && <p role="alert" className="text-sm text-destructive">二维码显示失败，请重新生成或换用新版浏览器。</p>}
  </>;
}
