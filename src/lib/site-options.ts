export type RadarDisplay = 'precipitation-type' | 'reflectivity';
export type SiteOptions = { radarDisplay: RadarDisplay };
export const defaultSiteOptions: SiteOptions = { radarDisplay: 'precipitation-type' };

export function parseSiteOptions(value: unknown): SiteOptions {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      !('radarDisplay' in value) || typeof value.radarDisplay !== 'string' || !['precipitation-type', 'reflectivity'].includes(value.radarDisplay)) {
    throw new Error('Choose precipitation type or reflectivity.');
  }
  return { radarDisplay: value.radarDisplay as RadarDisplay };
}
