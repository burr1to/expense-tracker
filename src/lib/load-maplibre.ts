/**
 * MapLibre 6 parses map data in a separate worker file, and cannot find that
 * file on its own once Next.js has bundled it: the map then stays blank, with
 * no streets or pins. `new URL(..., import.meta.url)` makes the bundler publish
 * the file and gives its address. Load MapLibre only through here.
 */
export async function loadMapLibre() {
  const maplibre = await import("maplibre-gl");
  maplibre.setWorkerUrl(new URL("maplibre-gl/dist/maplibre-gl-worker.mjs", import.meta.url).toString());
  return maplibre;
}
