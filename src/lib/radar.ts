import { getJson, recent } from './weather';
import { path } from './paths';
import { parseSiteOptions, type RadarDisplay } from './site-options';
import builtOptions from '../data/site-options.json';

const radar = 'https://mapservices.weather.noaa.gov/eventdriven/rest/services/radar/radar_base_reflectivity_time/ImageServer';

type ReflectivityFrame = { kind: 'reflectivity'; time: number; rasterId: number };
type PrecipitationFrame = { kind: 'precipitation-type'; time: number; host: string; path: string };
export type RadarFrame = ReflectivityFrame | PrecipitationFrame;
export type RadarView = { box: string; width: number; height: number };
let options: Promise<RadarDisplay> | undefined;

export function getRadarDisplay() {
  return options ??= fetch(path('site-options.json'), { cache: 'no-store' })
    .then((response) => { if (!response.ok) throw new Error('Options unavailable'); return response.json(); })
    .then((value) => parseSiteOptions(value).radarDisplay).catch(() => parseSiteOptions(builtOptions).radarDisplay);
}

export function radarDescription(display: RadarDisplay) {
  return display === 'precipitation-type' ? 'RainViewer · Radar reflectivity with rain/snow colors' : 'NOAA/NWS base reflectivity';
}

export async function getRadarFrames(signal?: AbortSignal, display?: RadarDisplay): Promise<RadarFrame[]> {
  display ??= await getRadarDisplay();
  if (display === 'precipitation-type') {
    const data = await getJson<{ host: string; radar?: { past?: { time: number; path: string }[] } }>('https://api.rainviewer.com/public/weather-maps.json', signal);
    const host = new URL(data.host);
    if (host.protocol !== 'https:' || host.hostname !== 'tilecache.rainviewer.com' || host.username || host.password || host.port) throw new Error('Invalid radar tile provider');
    const scans = new Map<number, PrecipitationFrame>();
    for (const frame of data.radar?.past ?? []) {
      const time = frame.time * 1000;
      if (!Number.isInteger(frame.time) || !recent(time, 130) || !/^\/v2\/radar\/[a-zA-Z0-9_-]+$/.test(frame.path)) continue;
      scans.set(time, { kind: 'precipitation-type', time, path: frame.path, host: host.origin });
    }
    const frames = [...scans.values()].sort((a, b) => a.time - b.time).slice(-9);
    if (!frames.length || !recent(frames.at(-1)!.time, 30)) throw new Error('No recent precipitation-type frames');
    return frames;
  }
  const query = new URLSearchParams({
    where: "idp_subset = 'CONUS' AND category = 1", outFields: 'objectid,idp_subset,idp_validtime', returnGeometry: 'false',
    orderByFields: 'idp_validtime DESC,objectid DESC', resultRecordCount: '24', f: 'json',
  });
  const data = await getJson<{ features?: { attributes: { objectid: number; idp_subset: string; idp_validtime: number } }[] }>(radar + '/query?' + query, signal);
  const scans = new Map<number, ReflectivityFrame>();
  for (const { attributes: { objectid, idp_subset, idp_validtime } } of data.features ?? []) {
    if (idp_subset !== 'CONUS' || !Number.isInteger(objectid) || objectid <= 0 || !Number.isFinite(idp_validtime) ||
        !recent(idp_validtime, 120) || scans.has(idp_validtime)) continue;
    scans.set(idp_validtime, { kind: 'reflectivity', time: idp_validtime, rasterId: objectid });
  }
  const frames = [...scans.values()].sort((a, b) => b.time - a.time).slice(0, 9).reverse();
  if (!frames.length) throw new Error('No recent radar frames');
  return frames;
}

export function radarImageUrl({ box, width, height }: RadarView, frame: ReflectivityFrame) {
  return radar + '/exportImage?' + new URLSearchParams({
    bbox: box, bboxSR: '3857', imageSR: '3857', size: width + ',' + height, adjustAspectRatio: 'false',
    format: 'png32', f: 'image', time: String(frame.time),
    mosaicRule: JSON.stringify({ mosaicMethod: 'esriMosaicLockRaster', lockRasterIds: [frame.rasterId] }),
  });
}

const tileCache = new Map<string, Promise<HTMLImageElement>>();
const frameCache = new Map<string, Promise<string>>();
function tileImage(url: string) {
  if (tileCache.has(url)) return tileCache.get(url)!;
  const promise = new Promise<HTMLImageElement>((resolve, reject) => {
    const image = new Image();
    image.crossOrigin = 'anonymous';
    const timer = window.setTimeout(() => { image.removeAttribute('src'); reject(new Error('Radar tile timed out')); }, 10_000);
    image.onload = () => { window.clearTimeout(timer); resolve(image); };
    image.onerror = () => { window.clearTimeout(timer); reject(new Error('Radar tile unavailable')); };
    image.src = url;
  }).catch((error) => { tileCache.delete(url); throw error; });
  tileCache.set(url, promise);
  if (tileCache.size > 128) tileCache.delete(tileCache.keys().next().value!);
  return promise;
}

// Project the provider's native EPSG:3857 tiles into the exact same view used by
// satellite imagery and county outlines. All tiles use one published frame path.
export async function radarImageSource(view: RadarView, frame: RadarFrame): Promise<string> {
  if (frame.kind === 'reflectivity') return radarImageUrl(view, frame);
  const key = [frame.host, frame.path, view.box, view.width, view.height].join('|');
  if (frameCache.has(key)) return frameCache.get(key)!;
  const render = (async () => {
    const [west, south, east, north] = view.box.split(',').map(Number);
    if (![west, south, east, north, view.width, view.height].every(Number.isFinite) || east <= west || north <= south || view.width < 1 || view.height < 1) throw new Error('Invalid radar view');
    const circumference = 2 * Math.PI * 6_378_137;
    const desired = Math.max((east - west) / view.width, (north - south) / view.height);
    let zoom = Math.max(0, Math.min(7, Math.ceil(Math.log2(circumference / (256 * desired)))));
    const tileCount = (level: number) => {
      const count = 2 ** level;
      return (Math.floor((east / circumference + .5) * count - 1e-9) - Math.floor((west / circumference + .5) * count) + 1)
        * (Math.floor((.5 - south / circumference) * count - 1e-9) - Math.floor((.5 - north / circumference) * count) + 1);
    };
    while (zoom > 0 && tileCount(zoom) > 8) zoom--;
    const world = 256 * 2 ** zoom;
    const left = (west / circumference + .5) * world;
    const right = (east / circumference + .5) * world;
    const top = (.5 - north / circumference) * world;
    const bottom = (.5 - south / circumference) * world;
    const canvas = document.createElement('canvas');
    canvas.width = view.width; canvas.height = view.height;
    const context = canvas.getContext('2d');
    if (!context) throw new Error('Radar rendering unavailable');
    context.imageSmoothingEnabled = false;
    const tiles: Promise<void>[] = [];
    const scaleX = view.width / (right - left);
    const scaleY = view.height / (bottom - top);
    for (let y = Math.max(0, Math.floor(top / 256)); y <= Math.min(2 ** zoom - 1, Math.floor((bottom - 1e-6) / 256)); y++) {
      for (let x = Math.max(0, Math.floor(left / 256)); x <= Math.min(2 ** zoom - 1, Math.floor((right - 1e-6) / 256)); x++) {
        const url = `${frame.host}${frame.path}/256/${zoom}/${x}/${y}/2/0_1.png`;
        tiles.push(tileImage(url).then((tile) => { context.drawImage(tile, (x * 256 - left) * scaleX, (y * 256 - top) * scaleY, 256 * scaleX, 256 * scaleY); }));
      }
    }
    if (!tiles.length) throw new Error('This view is outside radar coverage');
    await Promise.all(tiles);
    return canvas.toDataURL('image/png');
  })().catch((error) => { frameCache.delete(key); throw error; });
  frameCache.set(key, render);
  if (frameCache.size > 24) frameCache.delete(frameCache.keys().next().value!);
  return render;
}
