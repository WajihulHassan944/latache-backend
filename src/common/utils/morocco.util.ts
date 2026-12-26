/**
 * Coarse outline of the area Latache serves (Morocco, including the southern
 * provinces), as [longitude, latitude] pairs. The coast is drawn ~20 km
 * offshore so harbour and beach addresses pass; the Canary Islands, mainland
 * Spain, Algeria and everywhere else fall outside. This is a "is this address
 * plausibly in our market" check, not a legal boundary.
 */
export const MOROCCO_OUTLINE: ReadonlyArray<readonly [number, number]> = [
  [-6.1, 35.95],
  [-5.2, 35.95],
  [-4.4, 35.4],
  [-2.9, 35.5],
  [-2.1, 35.2],
  [-1.65, 34.7],
  [-1.6, 33.6],
  [-0.95, 32.5],
  [-1.1, 32.0],
  [-2.8, 31.9],
  [-3.6, 30.8],
  [-5.4, 29.6],
  [-7.3, 29.3],
  [-8.6, 28.7],
  [-8.6, 26.0],
  [-12.0, 26.0],
  [-12.0, 23.4],
  [-13.0, 23.0],
  [-13.1, 21.3],
  [-16.9, 21.3],
  [-17.0, 20.7],
  [-17.3, 20.7],
  [-17.2, 21.6],
  [-16.3, 23.8],
  [-14.8, 26.1],
  [-13.7, 27.1],
  [-13.1, 28.1],
  [-11.5, 28.8],
  [-10.4, 29.5],
  [-10.0, 30.5],
  [-10.0, 31.6],
  [-9.5, 32.5],
  [-8.7, 33.4],
  [-7.7, 33.8],
  [-6.9, 34.3],
  [-6.4, 35.2],
];

export const isWithinMorocco = (latitude: number, longitude: number): boolean => {
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) return false;
  let inside = false;
  for (let i = 0, j = MOROCCO_OUTLINE.length - 1; i < MOROCCO_OUTLINE.length; j = i++) {
    const [xi, yi] = MOROCCO_OUTLINE[i]!;
    const [xj, yj] = MOROCCO_OUTLINE[j]!;
    if (yi > latitude !== yj > latitude && longitude < ((xj - xi) * (latitude - yi)) / (yj - yi) + xi) {
      inside = !inside;
    }
  }
  return inside;
};

/** The same outline as a PostgreSQL `polygon` literal, for `polygon @> point(lng, lat)`. */
export const MOROCCO_POLYGON_LITERAL = `(${MOROCCO_OUTLINE.map(([lng, lat]) => `(${lng},${lat})`).join(',')})`;
