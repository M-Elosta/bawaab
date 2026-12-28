// The dashboard can be installed on a phone as an app: a web app manifest and the
// Bawwab logo. Pages are never cached and still run no scripts.
import { describe, expect, it } from "vitest";
import { setup } from "./helpers.ts";

describe("phone app", () => {
  it("serves the manifest, and it lists the icons a phone needs", async () => {
    const t = setup();
    const res = await t.web().request("/manifest.webmanifest");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("application/manifest+json");
    const m = (await res.json()) as { name: string; start_url: string; display: string; icons: { src: string; sizes: string; purpose: string }[] };
    expect(m).toMatchObject({ name: "Bawwab", start_url: "/", display: "standalone" });
    expect(m.icons.map((i) => `${i.sizes} ${i.purpose}`)).toEqual(expect.arrayContaining(["192x192 any", "512x512 any", "512x512 maskable"]));
    // Every icon it lists is really there.
    for (const icon of m.icons) {
      const r = await t.web().request(icon.src);
      expect(r.status, icon.src).toBe(200);
      expect(r.headers.get("content-type"), icon.src).toMatch(/^image\//);
    }
  });

  it("serves the iPhone home screen icon, as a PNG of the right size", async () => {
    const t = setup();
    for (const path of ["/apple-touch-icon.png", "/icons/apple-touch-icon.png"]) {
      const res = await t.web().request(path);
      expect(res.status).toBe(200);
      const png = new Uint8Array(await res.arrayBuffer());
      expect(Array.from(png.slice(1, 4), (b) => String.fromCharCode(b)).join("")).toBe("PNG");
      const view = new DataView(png.buffer);
      expect([view.getUint32(16), view.getUint32(20)]).toEqual([180, 180]);
    }
  });

  it("the logo may be cached; pages never are", async () => {
    const t = setup();
    expect((await t.web().request("/icons/icon-192.png")).headers.get("cache-control")).toBe("public, max-age=86400");
    const page = await t.web().request("/");
    expect(page.status).toBe(200);
    expect(page.headers.get("cache-control")).toBe("no-store");
    // Only these exact paths are files: anything else under /icons is not found.
    expect((await t.web().request("/icons/other.png")).status).toBe(404);
  });

  it("every page links the manifest and the icons, and the CSP allows them but still no scripts", async () => {
    const t = setup();
    const res = await t.web().request("/");
    const body = await res.text();
    expect(body).toContain('<link rel="manifest" href="/manifest.webmanifest">');
    expect(body).toContain('<link rel="apple-touch-icon" href="/icons/apple-touch-icon.png">');
    expect(body).toContain('<meta name="theme-color" content="#0d3b2e">');
    const csp = res.headers.get("content-security-policy")!;
    expect(csp).toContain("manifest-src 'self'");
    expect(csp).toContain("img-src 'self'");
    expect(csp).toContain("default-src 'none'");
    expect(csp).not.toContain("script-src");
  });
});
