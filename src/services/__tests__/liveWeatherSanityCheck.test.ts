/**
 * fetchLiveWeather — WeatherAPI vs Open-Meteo sanity check
 *
 * Without a fresh AEMET reading, a large temperature gap between WeatherAPI and
 * Open-Meteo means WeatherAPI is wrong for that point (Los Cristianos, 04.12.2026:
 * WeatherAPI 12°C + "patchy rain" vs ~18°C and clear).
 */

type FetchLiveWeather = typeof import('../weatherService').fetchLiveWeather;

const weatherApiResponse = (tempC: number, code = 1000, cloud = 10) => ({
  current: {
    temp_c: tempC,
    humidity: 80,
    wind_kph: 10,
    gust_kph: 15,
    cloud,
    precip_mm: 0,
    is_day: 0,
    condition: { text: 'test', code },
  },
});

const openMeteoResponse = (tempC: number, weatherCode = 1) => ({
  current: {
    time: '2026-12-04T23:15',
    temperature_2m: tempC,
    relative_humidity_2m: 70,
    weather_code: weatherCode,
    wind_speed_10m: 8,
    wind_gusts_10m: 14,
    is_day: 0,
  },
});

function mockFetch(routes: { weatherApi?: object; openMeteo?: object; aemetFails?: boolean }) {
  global.fetch = jest.fn((url: string) => {
    if (url.includes('weatherapi.com') && routes.weatherApi) {
      return Promise.resolve({ ok: true, json: () => Promise.resolve(routes.weatherApi) });
    }
    if (url.includes('open-meteo.com') && routes.openMeteo) {
      return Promise.resolve({ ok: true, json: () => Promise.resolve(routes.openMeteo) });
    }
    // AEMET (expired key) and anything else
    return Promise.resolve({ ok: false, status: 401, json: () => Promise.resolve({}) });
  }) as unknown as typeof fetch;
}

describe('fetchLiveWeather sanity check (no fresh AEMET)', () => {
  const originalFetch = global.fetch;
  let fetchLiveWeather: FetchLiveWeather;

  beforeEach(() => {
    process.env.EXPO_PUBLIC_WEATHERAPI_KEY = 'test-key';
    process.env.EXPO_PUBLIC_AEMET_API_KEY = 'expired-key';
    jest.isolateModules(() => {
      fetchLiveWeather = require('../weatherService').fetchLiveWeather;
    });
  });

  afterEach(() => {
    global.fetch = originalFetch;
    delete process.env.EXPO_PUBLIC_WEATHERAPI_KEY;
    delete process.env.EXPO_PUBLIC_AEMET_API_KEY;
  });

  it('uses Open-Meteo when WeatherAPI temperature is far off', async () => {
    mockFetch({
      weatherApi: weatherApiResponse(12, 1063, 79),
      openMeteo: openMeteoResponse(18, 1),
    });

    const result = await fetchLiveWeather(28.1119, -16.7256, 'C419X', true);

    expect(result?.data.temperature).toBe(18);
    expect(result?.data.condition).toBe('clear-night');
  });

  it('keeps WeatherAPI when both sources roughly agree', async () => {
    mockFetch({
      weatherApi: weatherApiResponse(17, 1000),
      openMeteo: openMeteoResponse(18, 1),
    });

    const result = await fetchLiveWeather(28.1119, -16.7256, 'C419X', true);

    expect(result?.data.temperature).toBe(17);
  });

  it('keeps WeatherAPI when Open-Meteo is unavailable', async () => {
    mockFetch({ weatherApi: weatherApiResponse(12, 1000) });

    const result = await fetchLiveWeather(28.1119, -16.7256, 'C419X', true);

    expect(result?.data.temperature).toBe(12);
  });

  it('stops waiting for a hanging AEMET server after 4 seconds', async () => {
    mockFetch({
      weatherApi: weatherApiResponse(17, 1000),
      openMeteo: openMeteoResponse(18, 1),
    });
    const respond = global.fetch;
    global.fetch = jest.fn((url: string, init?: RequestInit) =>
      url.includes('aemet.es')
        ? new Promise((_, reject) => {
            init?.signal?.addEventListener('abort', () => reject(new Error('Aborted')));
          })
        : respond(url, init)
    ) as unknown as typeof fetch;

    jest.useFakeTimers();
    try {
      let result: Awaited<ReturnType<FetchLiveWeather>> | undefined;
      fetchLiveWeather(28.1119, -16.7256, 'C419X', true).then((r) => {
        result = r;
      });

      await jest.advanceTimersByTimeAsync(3900);
      expect(result).toBeUndefined();

      await jest.advanceTimersByTimeAsync(200);
      expect(result?.data.temperature).toBe(17);
    } finally {
      jest.useRealTimers();
    }
  });
});
