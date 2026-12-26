import { isWithinMorocco, MOROCCO_POLYGON_LITERAL } from './morocco.util';

describe('isWithinMorocco', () => {
  it.each([
    ['Casablanca', 33.5731, -7.5898],
    ['Rabat', 34.0209, -6.8416],
    ['Tangier', 35.7595, -5.834],
    ['Marrakesh', 31.6295, -7.9811],
    ['Fes', 34.0181, -5.0078],
    ['Agadir', 30.4278, -9.5981],
    ['Oujda', 34.6814, -1.9086],
    ['Nador', 35.1681, -2.9335],
    ['Al Hoceima', 35.2517, -3.9372],
    ['Essaouira', 31.5085, -9.7595],
    ['Figuig', 32.1092, -1.2269],
    ['Zagora', 30.3306, -5.8381],
    ['Tarfaya', 27.9394, -12.9237],
    ['Laayoune', 27.1253, -13.1625],
    ['Dakhla', 23.6848, -15.958],
  ])('accepts %s', (_name, lat, lng) => {
    expect(isWithinMorocco(lat, lng)).toBe(true);
  });

  it.each([
    ['Islamabad', 33.6844, 73.0479],
    ['Algiers', 36.7538, 3.0588],
    ['Oran', 35.6971, -0.6308],
    ['Malaga', 36.7213, -4.4214],
    ['Las Palmas', 28.1235, -15.4363],
    ['Nouakchott', 18.0735, -15.9582],
    ['Birmingham', 52.4862, -1.8904],
    ['Null Island', 0, 0],
    ['swapped Casablanca', -7.5898, 33.5731],
  ])('rejects %s', (_name, lat, lng) => {
    expect(isWithinMorocco(lat, lng)).toBe(false);
  });

  it('rejects non-numbers and exposes a closed SQL polygon literal', () => {
    expect(isWithinMorocco(Number.NaN, 1)).toBe(false);
    expect(MOROCCO_POLYGON_LITERAL).toMatch(/^\(\(-?[\d.]+,-?[\d.]+\)(,\(-?[\d.]+,-?[\d.]+\))+\)$/);
  });
});
