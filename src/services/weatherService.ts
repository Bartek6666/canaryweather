import AsyncStorage from '@react-native-async-storage/async-storage';
import { supabase } from './supabase';
import {
  WeatherData,
  SunChanceResult,
  MonthlyStats,
  StationMapping,
  LiveWeatherData,
  WeatherCondition,
} from '../types';
import locationsMapping from '../constants/locations_mapping.json';

// ─── OFFLINE CACHE ────────────────────────────────────────────────────────────

const CACHE_KEY_PREFIX = 'weather_cache_';
const CACHE_EXPIRY_MS = 24 * 60 * 60 * 1000; // 24 hours

// ─── IN-MEMORY RATE LIMIT CACHE (15 min) ──────────────────────────────────────

const RATE_LIMIT_MS = 15 * 60 * 1000; // 15 minutes
const inMemoryCache: Map<string, { data: LiveWeatherData; timestamp: number }> = new Map();

/**
 * Gets data from in-memory cache if not expired (15 min TTL)
 * Prevents excessive API calls for the same station
 */
function getFromRateLimitCache(stationId: string): LiveWeatherData | null {
  const cached = inMemoryCache.get(stationId);
  if (!cached) return null;

  if (Date.now() - cached.timestamp > RATE_LIMIT_MS) {
    inMemoryCache.delete(stationId);
    return null;
  }

  return cached.data;
}

/**
 * Saves data to in-memory rate limit cache
 */
function saveToRateLimitCache(stationId: string, data: LiveWeatherData): void {
  inMemoryCache.set(stationId, { data, timestamp: Date.now() });
}

/**
 * Clears the in-memory rate limit cache (for testing purposes)
 */
export function clearRateLimitCache(): void {
  inMemoryCache.clear();
}

interface CachedWeatherData {
  data: LiveWeatherData;
  timestamp: number;
  stationId: string;
}

/**
 * Saves weather data to AsyncStorage cache
 */
async function saveWeatherToCache(stationId: string, data: LiveWeatherData): Promise<void> {
  try {
    const cacheEntry: CachedWeatherData = {
      data,
      timestamp: Date.now(),
      stationId,
    };
    await AsyncStorage.setItem(
      `${CACHE_KEY_PREFIX}${stationId}`,
      JSON.stringify(cacheEntry)
    );
  } catch (error) {
    console.warn('Failed to save weather to cache:', error);
  }
}

/**
 * Retrieves weather data from AsyncStorage cache
 * Returns null if cache is empty, expired, or invalid
 */
async function getWeatherFromCache(stationId: string): Promise<LiveWeatherData | null> {
  try {
    const cached = await AsyncStorage.getItem(`${CACHE_KEY_PREFIX}${stationId}`);
    if (!cached) return null;

    const cacheEntry: CachedWeatherData = JSON.parse(cached);

    // Validate cache entry structure
    if (!cacheEntry.data || !cacheEntry.timestamp || !cacheEntry.stationId) {
      return null;
    }

    // Check if cache is expired (older than 24 hours)
    if (Date.now() - cacheEntry.timestamp > CACHE_EXPIRY_MS) {
      console.log('[Cache] Weather data expired, removing');
      await AsyncStorage.removeItem(`${CACHE_KEY_PREFIX}${stationId}`);
      return null;
    }

    // Validate LiveWeatherData structure
    const data = cacheEntry.data;
    if (
      typeof data.temperature !== 'number' ||
      typeof data.humidity !== 'number' ||
      typeof data.windSpeed !== 'number' ||
      typeof data.weatherCode !== 'number' ||
      typeof data.condition !== 'string' ||
      typeof data.conditionLabelKey !== 'string'
    ) {
      console.warn('[Cache] Invalid weather data structure');
      return null;
    }

    return data;
  } catch (error) {
    console.warn('Failed to read weather from cache:', error);
    return null;
  }
}

// Constants from config
const MIN_SUN_HOURS = locationsMapping.sunChanceConfig.minSunHours;
const MAX_PRECIP = locationsMapping.sunChanceConfig.maxPrecip;
const NORTHERN_MULTIPLIER = locationsMapping.sunChanceConfig.northernMultiplier;

/** Average monthly temperatures for a single year (used by the "last 10 years" drill-down chart). */
export interface MonthlyTemperature {
  month: number; // 1-12
  avgTmax: number | null;
  avgTmin: number | null;
}

/**
 * Returns average monthly max/min temperatures for a station across one calendar year.
 * One year is ~365 daily rows (well under the row limit), so a single query is enough.
 * Months without data return nulls.
 */
export async function getYearlyMonthlyTemperatures(
  stationId: string,
  year: number
): Promise<MonthlyTemperature[]> {
  const result: MonthlyTemperature[] = Array.from({ length: 12 }, (_, i) => ({
    month: i + 1,
    avgTmax: null,
    avgTmin: null,
  }));

  let data;
  try {
    const res = await supabase
      .from('weather_data')
      .select('date, tmax, tmin')
      .eq('station_id', stationId)
      .gte('date', `${year}-01-01`)
      .lte('date', `${year}-12-31`);
    if (res.error) {
      console.warn('[YearChart] Cannot fetch monthly temperatures:', res.error.message);
      return result;
    }
    data = res.data;
  } catch {
    console.warn('[YearChart] Network error fetching monthly temperatures');
    return result;
  }

  const sums = Array.from({ length: 12 }, () => ({ maxSum: 0, maxN: 0, minSum: 0, minN: 0 }));
  for (const row of data ?? []) {
    const m = Number(row.date.slice(5, 7)) - 1; // 0-11, parsed from 'YYYY-MM-DD' (timezone-safe)
    if (row.tmax !== null) { sums[m].maxSum += row.tmax; sums[m].maxN++; }
    if (row.tmin !== null) { sums[m].minSum += row.tmin; sums[m].minN++; }
  }
  for (let i = 0; i < 12; i++) {
    result[i].avgTmax = sums[i].maxN > 0 ? Math.round((sums[i].maxSum / sums[i].maxN) * 10) / 10 : null;
    result[i].avgTmin = sums[i].minN > 0 ? Math.round((sums[i].minSum / sums[i].minN) * 10) / 10 : null;
  }
  return result;
}

/**
 * Calculates sun chance for a given station and date range
 * Sun Chance = (days with sol > 6h AND precip = 0) / total days
 * For northern stations without sol data, uses precip = 0 with 0.85 multiplier
 */
export async function calculateSunChance(
  stationId: string,
  month: number,
  dayStart: number = 1,
  dayEnd: number = 31
): Promise<SunChanceResult> {
  const station = locationsMapping.stations[stationId as keyof typeof locationsMapping.stations];
  const isNorthern = station?.isNorthern ?? false;

  // Query 10 years of data for the specified date range
  const tenYearsAgo = new Date();
  tenYearsAgo.setFullYear(tenYearsAgo.getFullYear() - 10);

  let data;
  try {
    const result = await supabase
      .from('weather_data')
      .select('date, sol, precip')
      .eq('station_id', stationId)
      .gte('date', tenYearsAgo.toISOString().split('T')[0]);

    if (result.error) {
      console.warn('[Offline] Cannot fetch sun chance data:', result.error.message);
      return {
        sunny_days: 0,
        total_days: 0,
        sun_chance: 0,
        confidence: 'low',
      };
    }
    data = result.data;
  } catch (error) {
    console.warn('[Offline] Network error fetching sun chance data');
    return {
      sunny_days: 0,
      total_days: 0,
      sun_chance: 0,
      confidence: 'low',
    };
  }

  if (!data || data.length === 0) {
    return {
      sunny_days: 0,
      total_days: 0,
      sun_chance: 0,
      confidence: 'low',
    };
  }

  // Filter data for the specified month and day range
  const filteredData = data.filter((row) => {
    const date = new Date(row.date);
    const rowMonth = date.getMonth() + 1;
    const rowDay = date.getDate();
    return rowMonth === month && rowDay >= dayStart && rowDay <= dayEnd;
  });

  const totalDays = filteredData.length;

  let sunnyDays: number;

  // Check if we have sol data
  const hasSolData = filteredData.some((row) => row.sol !== null);

  if (hasSolData) {
    // Use sol data: sunny day = sol > 6h AND precip = 0
    sunnyDays = filteredData.filter(
      (row) => row.sol !== null && row.sol > MIN_SUN_HOURS && (row.precip === null || row.precip <= MAX_PRECIP)
    ).length;
  } else {
    // No sol data: use precip = 0 as proxy, with multiplier for northern stations
    const dryDays = filteredData.filter(
      (row) => row.precip === null || row.precip <= MAX_PRECIP
    ).length;

    sunnyDays = isNorthern
      ? Math.round(dryDays * NORTHERN_MULTIPLIER)
      : dryDays;
  }

  const sunChance = totalDays > 0 ? Math.round((sunnyDays / totalDays) * 100) : 0;

  // Sun-chance level tier based on the percentage magnitude (how strong the sun outlook is).
  // A trip planner reads this as "how likely is sun", so higher % = better tier.
  // (This differs from the rain stat's confidence, which measures distance from a 50% coin-flip.)
  let confidence: 'high' | 'medium' | 'low';
  if (sunChance >= 70) {
    confidence = 'high';
  } else if (sunChance >= 45) {
    confidence = 'medium';
  } else {
    confidence = 'low';
  }

  return {
    sunny_days: sunnyDays,
    total_days: totalDays,
    sun_chance: sunChance,
    confidence,
  };
}

/**
 * Result with fallback station info
 */
export interface SunChanceWithFallback {
  result: SunChanceResult;
  fallbackStation?: {
    stationId: string;
    name: string;
    distance: number;
  };
}

/**
 * Calculates sun chance with automatic fallback to nearest station with data
 * If the requested station has no data, finds the nearest station that does
 */
export async function calculateSunChanceWithFallback(
  stationId: string,
  stationLat: number,
  stationLon: number,
  month: number,
  dayStart: number = 1,
  dayEnd: number = 31
): Promise<SunChanceWithFallback> {
  // First try the requested station
  const result = await calculateSunChance(stationId, month, dayStart, dayEnd);

  // If we have data, return it
  if (result.total_days > 0) {
    return { result };
  }

  // No data - find nearest stations and try each until we find one with data
  const nearestStations = findNearestStations(stationLat, stationLon, 5, true);

  for (const station of nearestStations) {
    // Skip the original station
    if (station.stationId === stationId) continue;

    const fallbackResult = await calculateSunChance(station.stationId, month, dayStart, dayEnd);

    if (fallbackResult.total_days > 0) {
      return {
        result: fallbackResult,
        fallbackStation: {
          stationId: station.stationId,
          name: station.name,
          distance: station.distance,
        },
      };
    }
  }

  // No station has data - return empty result
  return { result };
}

/**
 * Calculates typical wind speed for a station based on regional characteristics
 * Canary Islands climatology: Trade winds (Alisios) from NE throughout the year
 * - Northern/eastern coasts: stronger winds due to direct trade wind exposure
 * - Southern/western coasts: sheltered, lighter winds
 * - High altitude: strongest winds
 * - Summer months (June-Sept): windier period
 */
function getTypicalWindSpeed(stationId: string, month: number): number {
  const station = locationsMapping.stations[stationId as keyof typeof locationsMapping.stations];
  if (!station) return 15; // Default fallback

  const isNorthern = station.isNorthern ?? false;
  const isHighAltitude = (station as { isHighAltitude?: boolean }).isHighAltitude ?? false;

  // Base wind speeds (km/h) based on regional exposure
  let baseWind: number;
  if (isHighAltitude) {
    baseWind = 25; // Mountain stations are windiest
  } else if (isNorthern) {
    baseWind = 18; // Northern coasts exposed to trade winds
  } else {
    baseWind = 12; // Southern coasts more sheltered
  }

  // Monthly variation: summer is windier (June-September)
  const summerMonths = [6, 7, 8, 9];
  const winterMonths = [12, 1, 2];

  if (summerMonths.includes(month)) {
    baseWind += 4; // Summer wind boost
  } else if (winterMonths.includes(month)) {
    baseWind -= 2; // Winter slightly calmer
  }

  return Math.round(baseWind);
}

/**
 * Gets monthly statistics for a station
 */
export async function getMonthlyStats(stationId: string): Promise<MonthlyStats[]> {
  const tenYearsAgo = new Date();
  tenYearsAgo.setFullYear(tenYearsAgo.getFullYear() - 10);

  let data;
  try {
    const result = await supabase
      .from('weather_data')
      .select('date, tmax, tmin, precip, sol, velmedia')
      .eq('station_id', stationId)
      .gte('date', tenYearsAgo.toISOString().split('T')[0]);

    if (result.error) {
      console.warn('[Offline] Cannot fetch monthly stats:', result.error.message);
      return [];
    }
    data = result.data;
  } catch (error) {
    console.warn('[Offline] Network error fetching monthly stats');
    return [];
  }

  if (!data || data.length === 0) {
    return [];
  }

  // Group by month and calculate stats
  const monthlyData: Map<number, WeatherData[]> = new Map();

  data.forEach((row) => {
    const month = new Date(row.date).getMonth() + 1;
    if (!monthlyData.has(month)) {
      monthlyData.set(month, []);
    }
    monthlyData.get(month)!.push(row as WeatherData);
  });

  const stats: MonthlyStats[] = [];

  for (let month = 1; month <= 12; month++) {
    const monthData = monthlyData.get(month) || [];

    if (monthData.length === 0) {
      stats.push({
        month,
        avg_tmax: 0,
        avg_tmin: 0,
        avg_precip: 0,
        avg_sol: 0,
        avg_wind: getTypicalWindSpeed(stationId, month),
        sun_chance: 0,
        rain_days: 0,
        total_days: 0,
      });
      continue;
    }

    const validTmax = monthData.filter((d) => d.tmax !== null);
    const validTmin = monthData.filter((d) => d.tmin !== null);
    const validPrecip = monthData.filter((d) => d.precip !== null);
    const validSol = monthData.filter((d) => d.sol !== null);
    const validWind = monthData.filter((d) => d.velmedia !== null);

    const avgTmax = validTmax.length > 0
      ? validTmax.reduce((sum, d) => sum + (d.tmax || 0), 0) / validTmax.length
      : 0;

    const avgTmin = validTmin.length > 0
      ? validTmin.reduce((sum, d) => sum + (d.tmin || 0), 0) / validTmin.length
      : 0;

    const avgPrecip = validPrecip.length > 0
      ? validPrecip.reduce((sum, d) => sum + (d.precip || 0), 0) / validPrecip.length
      : 0;

    const avgSol = validSol.length > 0
      ? validSol.reduce((sum, d) => sum + (d.sol || 0), 0) / validSol.length
      : 0;

    // Calculate average wind from historical data, or fall back to typical estimate
    // AEMET provides velmedia in m/s, convert to km/h (multiply by 3.6)
    const avgWind = validWind.length > 0
      ? (validWind.reduce((sum, d) => sum + (d.velmedia || 0), 0) / validWind.length) * 3.6
      : null; // Will use getTypicalWindSpeed as fallback

    const rainDaysTotal = monthData.filter((d) => d.precip !== null && d.precip > 0).length;

    // Calculate number of unique years to get average rain days per year
    const uniqueYears = new Set(monthData.map((d) => new Date(d.date).getFullYear()));
    const yearsCount = uniqueYears.size || 1;
    // Keep 1 decimal so the UI can show "< 1 day" instead of a misleading "0"
    // for very dry months (e.g. Maspalomas in July ≈ 0.3 rainy days).
    const rainDaysAvg = Math.round((rainDaysTotal / yearsCount) * 10) / 10;

    const sunnyDays = monthData.filter(
      (d) => d.sol !== null && d.sol > MIN_SUN_HOURS && (d.precip === null || d.precip <= MAX_PRECIP)
    ).length;

    stats.push({
      month,
      avg_tmax: Math.round(avgTmax * 10) / 10,
      avg_tmin: Math.round(avgTmin * 10) / 10,
      avg_precip: Math.round(avgPrecip * 10) / 10,
      avg_sol: Math.round(avgSol * 10) / 10,
      // Use actual historical wind data if available, otherwise fall back to typical estimate
      avg_wind: avgWind !== null ? Math.round(avgWind * 10) / 10 : getTypicalWindSpeed(stationId, month),
      sun_chance: monthData.length > 0 ? Math.round((sunnyDays / monthData.length) * 100) : 0,
      rain_days: rainDaysAvg,
      total_days: monthData.length,
    });
  }

  return stats;
}

// ─── WIND STABILITY CALCULATION ───────────────────────────────────────────────

export interface WindStabilityResult {
  stability: number; // 0-100% (higher = more stable/consistent winds)
  standardDeviation: number; // km/h
  averageSpeed: number; // km/h
  windRange: { min: number; max: number }; // Typical wind range (avg ± stdDev)
  windyDays: number; // Days with wind > 20 km/h (per month average)
  sampleCount: number; // Number of measurements
  confidence: 'high' | 'medium' | 'low';
}

/**
 * Calculates wind stability for a given station and month
 * Based on standard deviation of wind speeds over the last 10 years
 *
 * Trade winds (Alisios) in Canary Islands are famously consistent,
 * so high stability (low std dev) indicates reliable trade wind conditions
 *
 * @param stationId AEMET station ID
 * @param month Month number (1-12)
 * @returns WindStabilityResult with stability percentage and details
 */
export async function calculateWindStability(
  stationId: string,
  month: number
): Promise<WindStabilityResult> {
  const tenYearsAgo = new Date();
  tenYearsAgo.setFullYear(tenYearsAgo.getFullYear() - 10);

  let data;
  try {
    const result = await supabase
      .from('weather_data')
      .select('date, velmedia')
      .eq('station_id', stationId)
      .gte('date', tenYearsAgo.toISOString().split('T')[0]);

    if (result.error) {
      console.warn('[Offline] Cannot fetch wind stability data:', result.error.message);
      return {
        stability: 0,
        standardDeviation: 0,
        averageSpeed: 0,
        windRange: { min: 0, max: 0 },
        windyDays: 0,
        sampleCount: 0,
        confidence: 'low',
      };
    }
    data = result.data;
  } catch (error) {
    console.warn('[Offline] Network error fetching wind stability data');
    return {
      stability: 0,
      standardDeviation: 0,
      averageSpeed: 0,
      windRange: { min: 0, max: 0 },
      windyDays: 0,
      sampleCount: 0,
      confidence: 'low',
    };
  }

  if (!data || data.length === 0) {
    return {
      stability: 0,
      standardDeviation: 0,
      averageSpeed: 0,
      windRange: { min: 0, max: 0 },
      windyDays: 0,
      sampleCount: 0,
      confidence: 'low',
    };
  }

  // Filter data for the specified month and valid wind readings
  const monthData = data.filter((row) => {
    const date = new Date(row.date);
    const rowMonth = date.getMonth() + 1;
    return rowMonth === month && row.velmedia !== null && row.velmedia > 0;
  });

  if (monthData.length === 0) {
    return {
      stability: 0,
      standardDeviation: 0,
      averageSpeed: 0,
      windRange: { min: 0, max: 0 },
      windyDays: 0,
      sampleCount: 0,
      confidence: 'low',
    };
  }

  // Calculate mean wind speed
  // AEMET provides velmedia in m/s, convert to km/h for display (multiply by 3.6)
  const windSpeedsKmh = monthData.map((row) => (row.velmedia as number) * 3.6);
  const mean = windSpeedsKmh.reduce((sum, speed) => sum + speed, 0) / windSpeedsKmh.length;

  // Calculate standard deviation
  const squaredDifferences = windSpeedsKmh.map((speed) => Math.pow(speed - mean, 2));
  const variance = squaredDifferences.reduce((sum, sq) => sum + sq, 0) / windSpeedsKmh.length;
  const standardDeviation = Math.sqrt(variance);

  // Convert standard deviation to stability percentage
  // Trade winds typically have std dev of 3-8 km/h (very stable)
  // Higher std dev means less predictable winds
  // Formula: stability = 100 - (stdDev * 6), clamped to 0-100
  // This gives: 0 km/h stdDev = 100%, ~8 km/h = 50%, ~16 km/h = 0%
  const stability = Math.max(0, Math.min(100, Math.round(100 - standardDeviation * 6)));

  // Calculate wind range (mean ± stdDev), clamped to minimum 0
  const windRangeMin = Math.max(0, Math.round(mean - standardDeviation));
  const windRangeMax = Math.round(mean + standardDeviation);

  // Count windy days (wind > 20 km/h) and calculate average per year
  const WINDY_THRESHOLD_KMH = 20;
  const windyDaysTotal = windSpeedsKmh.filter((speed) => speed > WINDY_THRESHOLD_KMH).length;
  // Calculate actual number of unique years in the data
  const uniqueYears = new Set(monthData.map((row) => new Date(row.date).getFullYear()));
  const yearsOfData = uniqueYears.size || 1;
  const windyDaysPerMonth = Math.round(windyDaysTotal / yearsOfData);

  // Determine confidence based on sample size
  let confidence: 'high' | 'medium' | 'low';
  if (monthData.length >= 200) {
    confidence = 'high';
  } else if (monthData.length >= 50) {
    confidence = 'medium';
  } else {
    confidence = 'low';
  }

  return {
    stability,
    standardDeviation: Math.round(standardDeviation * 10) / 10,
    averageSpeed: Math.round(mean * 10) / 10,
    windRange: { min: windRangeMin, max: windRangeMax },
    windyDays: windyDaysPerMonth,
    sampleCount: monthData.length,
    confidence,
  };
}

// ─── RAIN STATISTICS CALCULATION ──────────────────────────────────────────────

export interface RainStatsResult {
  daysWithoutRain: number; // Percentage of days without rain (0-100)
  totalRainyDays: number; // Count of rainy days (precip > 0.1mm)
  rainyDaysPerYear: number; // Average rainy days per year
  totalDays: number; // Total days measured
  averagePrecip: number; // Average precipitation (mm) on rainy days
  sampleCount: number; // Number of measurements
  yearsCount: number; // Number of unique years in the data
  confidence: 'high' | 'medium' | 'low';
}

/**
 * Calculates rain statistics for a given station and month
 * Based on 10 years of historical precipitation data
 *
 * A rainy day is defined as a day with precipitation > 0.1mm
 * (standard meteorological threshold)
 *
 * @param stationId AEMET station ID
 * @param month Month number (1-12)
 * @returns RainStatsResult with dry day percentage and precipitation details
 */
export async function calculateRainStats(
  stationId: string,
  month: number
): Promise<RainStatsResult> {
  const tenYearsAgo = new Date();
  tenYearsAgo.setFullYear(tenYearsAgo.getFullYear() - 10);

  let data;
  try {
    const result = await supabase
      .from('weather_data')
      .select('date, precip')
      .eq('station_id', stationId)
      .gte('date', tenYearsAgo.toISOString().split('T')[0]);

    if (result.error) {
      console.warn('[Offline] Cannot fetch rain stats data:', result.error.message);
      return {
        daysWithoutRain: 0,
        totalRainyDays: 0,
        rainyDaysPerYear: 0,
        totalDays: 0,
        averagePrecip: 0,
        sampleCount: 0,
        yearsCount: 0,
        confidence: 'low',
      };
    }
    data = result.data;
  } catch (error) {
    console.warn('[Offline] Network error fetching rain stats data');
    return {
      daysWithoutRain: 0,
      totalRainyDays: 0,
      rainyDaysPerYear: 0,
      totalDays: 0,
      averagePrecip: 0,
      sampleCount: 0,
      yearsCount: 0,
      confidence: 'low',
    };
  }

  if (!data || data.length === 0) {
    return {
      daysWithoutRain: 0,
      totalRainyDays: 0,
      rainyDaysPerYear: 0,
      totalDays: 0,
      averagePrecip: 0,
      sampleCount: 0,
      yearsCount: 0,
      confidence: 'low',
    };
  }

  // Filter data for the specified month with valid precip readings
  const monthData = data.filter((row) => {
    const date = new Date(row.date);
    const rowMonth = date.getMonth() + 1;
    return rowMonth === month && row.precip !== null;
  });

  if (monthData.length === 0) {
    return {
      daysWithoutRain: 0,
      totalRainyDays: 0,
      rainyDaysPerYear: 0,
      totalDays: 0,
      averagePrecip: 0,
      sampleCount: 0,
      yearsCount: 0,
      confidence: 'low',
    };
  }

  // Rainy day threshold: > 0.1mm (standard meteorological definition)
  const RAIN_THRESHOLD = 0.1;

  const rainyDays = monthData.filter((row) => row.precip > RAIN_THRESHOLD);
  const totalRainyDays = rainyDays.length;
  const totalDays = monthData.length;

  // Calculate number of unique years in the data
  const uniqueYears = new Set(monthData.map((row) => new Date(row.date).getFullYear()));
  const yearsCount = uniqueYears.size || 1;
  // Keep one decimal so rare-rain months stay consistent with the dry-day gauge
  // (e.g. 0.3 rainy days/year matches 99% dry — rounding to 0 looked like a contradiction)
  const rainyDaysPerYear = Math.round((totalRainyDays / yearsCount) * 10) / 10;

  // Calculate percentage of days WITHOUT rain (positive messaging)
  const daysWithoutRain = Math.round(((totalDays - totalRainyDays) / totalDays) * 100);

  // Calculate average precipitation on rainy days only
  const averagePrecip = totalRainyDays > 0
    ? rainyDays.reduce((sum, row) => sum + (row.precip as number), 0) / totalRainyDays
    : 0;

  // Determine confidence based on how decisive the result is
  // Values far from 50% (both high dry% and low dry%) indicate certain outcomes
  let confidence: 'high' | 'medium' | 'low';
  const distanceFrom50 = Math.abs(daysWithoutRain - 50);
  if (distanceFrom50 >= 25) {
    confidence = 'high'; // <=25% or >=75%: Very certain result
  } else if (distanceFrom50 >= 10) {
    confidence = 'medium'; // 26-40% or 60-74%: Moderately certain
  } else {
    confidence = 'low'; // 41-59%: Uncertain (could go either way)
  }

  return {
    daysWithoutRain,
    totalRainyDays,
    rainyDaysPerYear,
    totalDays,
    averagePrecip: Math.round(averagePrecip * 10) / 10,
    sampleCount: monthData.length,
    yearsCount,
    confidence,
  };
}

export interface MonthlyRainComparison {
  month: number;
  rainyDays: number; // Average rainy days for this month
  totalDays: number; // Days in month
}

// ─── ISLAND RANKINGS ──────────────────────────────────────────────────────────

export interface IslandRanking {
  island: string;
  value: number; // wind speed (km/h) or rainy days
  stationCount: number;
}

/**
 * Fetches all records from weather_data with pagination
 * Supabase server limits responses to 1000 rows, so we need to paginate
 */
async function fetchAllWeatherData<T>(
  selectColumns: string,
  filters: { dateGte: string; notNullColumn?: string }
): Promise<T[]> {
  const PAGE_SIZE = 1000;
  const allData: T[] = [];
  let offset = 0;
  let hasMore = true;

  while (hasMore) {
    let query = supabase
      .from('weather_data')
      .select(selectColumns)
      .gte('date', filters.dateGte)
      .order('date', { ascending: true })
      .range(offset, offset + PAGE_SIZE - 1);

    if (filters.notNullColumn) {
      query = query.not(filters.notNullColumn, 'is', null);
    }

    const { data, error } = await query;

    if (error || !data) {
      console.warn('[Offline] Error fetching weather data page:', error?.message);
      break;
    }

    allData.push(...(data as T[]));

    if (data.length < PAGE_SIZE) {
      hasMore = false;
    } else {
      offset += PAGE_SIZE;
    }
  }

  return allData;
}

const RANKING_CACHE_DURATION = 7 * 24 * 60 * 60 * 1000; // 7 days

/**
 * Gets wind speed ranking by island for a specific month
 * Returns islands sorted from windiest to calmest
 */
export async function getWindRankingByIsland(month: number): Promise<IslandRanking[]> {
  // Check cache first
  const cacheKey = `wind_ranking_v2_${month}`;
  try {
    const cached = await AsyncStorage.getItem(cacheKey);
    if (cached) {
      const { data, timestamp } = JSON.parse(cached);
      if (Date.now() - timestamp < RANKING_CACHE_DURATION) {
        return data;
      }
    }
  } catch (error) {
    // Cache read failed, continue with fetch
  }

  const tenYearsAgo = new Date();
  tenYearsAgo.setFullYear(tenYearsAgo.getFullYear() - 10);

  try {
    // Get all station IDs grouped by island
    const stationsByIsland: Map<string, string[]> = new Map();
    const stations = locationsMapping.stations as Record<string, StationMapping>;

    for (const [stationId, station] of Object.entries(stations)) {
      // Skip high altitude stations for fair comparison
      if (station.isHighAltitude) continue;

      const island = station.island;
      if (!stationsByIsland.has(island)) {
        stationsByIsland.set(island, []);
      }
      stationsByIsland.get(island)!.push(stationId);
    }

    // Fetch wind data for all stations with pagination
    const data = await fetchAllWeatherData<{ station_id: string; date: string; velmedia: number }>(
      'station_id, date, velmedia',
      { dateGte: tenYearsAgo.toISOString().split('T')[0], notNullColumn: 'velmedia' }
    );

    if (data.length === 0) {
      console.warn('[Offline] No wind ranking data available');
      return [];
    }

    // Calculate average wind speed per island for the specified month
    const islandStats: Map<string, { totalWind: number; count: number; stationCount: number }> = new Map();

    for (const [island, stationIds] of stationsByIsland) {
      islandStats.set(island, { totalWind: 0, count: 0, stationCount: stationIds.length });
    }

    for (const row of data) {
      const date = new Date(row.date);
      if (date.getMonth() + 1 !== month) continue;

      const station = stations[row.station_id];
      if (!station || station.isHighAltitude) continue;

      const island = station.island;
      const stats = islandStats.get(island);
      if (stats && row.velmedia !== null) {
        // AEMET provides velmedia in m/s, convert to km/h (multiply by 3.6)
        stats.totalWind += row.velmedia * 3.6;
        stats.count++;
      }
    }

    // Build ranking sorted by wind speed (descending)
    const ranking: IslandRanking[] = [];
    for (const [island, stats] of islandStats) {
      if (stats.count > 0) {
        ranking.push({
          island,
          value: Math.round((stats.totalWind / stats.count) * 10) / 10,
          stationCount: stats.stationCount,
        });
      }
    }

    const sortedRanking = ranking.sort((a, b) => b.value - a.value);

    // Save to cache
    try {
      await AsyncStorage.setItem(cacheKey, JSON.stringify({ data: sortedRanking, timestamp: Date.now() }));
    } catch (error) {
      // Cache write failed, continue
    }

    return sortedRanking;
  } catch (error) {
    console.warn('[Offline] Network error fetching wind ranking');
    return [];
  }
}

/**
 * Gets rain ranking by island for a specific month
 * Returns islands sorted from rainiest to driest
 */
export async function getRainRankingByIsland(month: number): Promise<IslandRanking[]> {
  // Check cache first
  const cacheKey = `rain_ranking_v5_${month}`;
  try {
    const cached = await AsyncStorage.getItem(cacheKey);
    if (cached) {
      const { data, timestamp } = JSON.parse(cached);
      if (Date.now() - timestamp < RANKING_CACHE_DURATION) {
        return data;
      }
    }
  } catch (error) {
    // Cache read failed, continue with fetch
  }

  const tenYearsAgo = new Date();
  tenYearsAgo.setFullYear(tenYearsAgo.getFullYear() - 10);

  try {
    // Get all station IDs grouped by island
    const stationsByIsland: Map<string, string[]> = new Map();
    const stations = locationsMapping.stations as Record<string, StationMapping>;

    for (const [stationId, station] of Object.entries(stations)) {
      // Skip high altitude stations for fair comparison
      if (station.isHighAltitude) continue;

      const island = station.island;
      if (!stationsByIsland.has(island)) {
        stationsByIsland.set(island, []);
      }
      stationsByIsland.get(island)!.push(stationId);
    }

    // Fetch precip data for all stations with pagination
    const data = await fetchAllWeatherData<{ station_id: string; date: string; precip: number | null }>(
      'station_id, date, precip',
      { dateGte: tenYearsAgo.toISOString().split('T')[0] }
    );

    if (data.length === 0) {
      console.warn('[Offline] No rain ranking data available');
      return [];
    }

    const RAIN_THRESHOLD = 0.1;

    // Calculate average precipitation (mm) per island for the specified month
    const islandStats: Map<string, { totalPrecip: number; totalDays: number; years: Set<number>; stationCount: number }> = new Map();

    for (const [island, stationIds] of stationsByIsland) {
      islandStats.set(island, { totalPrecip: 0, totalDays: 0, years: new Set(), stationCount: stationIds.length });
    }

    for (const row of data) {
      if (row.precip === null) continue;

      const date = new Date(row.date);
      if (date.getMonth() + 1 !== month) continue;

      const station = stations[row.station_id];
      if (!station || station.isHighAltitude) continue;

      const island = station.island;
      const stats = islandStats.get(island);
      if (stats) {
        stats.totalDays++;
        stats.years.add(date.getFullYear());
        stats.totalPrecip += row.precip;
      }
    }

    // Build ranking sorted by precipitation (descending - rainiest first)
    const ranking: IslandRanking[] = [];
    for (const [island, stats] of islandStats) {
      const yearsCount = stats.years.size || 1;
      if (stats.totalDays > 0) {
        // Average monthly precipitation per year, per station — divide by stationCount
        // so islands with more stations aren't ranked rainier just for having more sensors.
        // Keep one decimal so very dry islands stay consistent with the intensity card
        // (rounding to 0 mm looked like "no rain" despite the gauge/card showing some).
        ranking.push({
          island,
          value: Math.round((stats.totalPrecip / yearsCount / stats.stationCount) * 10) / 10,
          stationCount: stats.stationCount,
        });
      }
    }

    const sortedRanking = ranking.sort((a, b) => b.value - a.value);

    // Save to cache
    try {
      await AsyncStorage.setItem(cacheKey, JSON.stringify({ data: sortedRanking, timestamp: Date.now() }));
    } catch (error) {
      // Cache write failed, continue
    }

    return sortedRanking;
  } catch (error) {
    console.warn('[Offline] Network error fetching rain ranking');
    return [];
  }
}

/**
 * Finds the nearest station to given coordinates
 * @param excludeHighAltitude If true (default), excludes high altitude stations (Izaña, Roque de los Muchachos)
 * @param forceHighAltitude If true, prefers high altitude stations (for mountain peaks), falls back to regular stations if none available
 */
export function findNearestStation(
  lat: number,
  lon: number,
  excludeHighAltitude: boolean = true,
  forceHighAltitude: boolean = false
): { stationId: string; distance: number; station: StationMapping; isHighAltitudeFallback?: boolean } | null {
  const stations = locationsMapping.stations as Record<string, StationMapping>;

  let nearestHighAltitude: { id: string; distance: number } | null = null;
  let nearestRegular: { id: string; distance: number } | null = null;

  for (const [stationId, station] of Object.entries(stations)) {
    const distance = haversineDistance(lat, lon, station.latitude, station.longitude);

    if (station.isHighAltitude) {
      // Track nearest high altitude station
      if (!nearestHighAltitude || distance < nearestHighAltitude.distance) {
        nearestHighAltitude = { id: stationId, distance };
      }
    } else {
      // Track nearest regular station
      if (!nearestRegular || distance < nearestRegular.distance) {
        nearestRegular = { id: stationId, distance };
      }
    }
  }

  // For mountain peaks: prefer high altitude station, fallback to regular if too far
  // Fallback threshold: use regular station if high altitude is >3x farther and regular is <40km
  const HIGH_ALT_FALLBACK_RATIO = 3;
  const REGULAR_STATION_MAX_KM = 40;

  if (forceHighAltitude) {
    const shouldFallback = nearestHighAltitude && nearestRegular &&
      nearestRegular.distance < REGULAR_STATION_MAX_KM &&
      nearestHighAltitude.distance > nearestRegular.distance * HIGH_ALT_FALLBACK_RATIO;

    if (nearestHighAltitude && !shouldFallback) {
      return {
        stationId: nearestHighAltitude.id,
        distance: Math.round(nearestHighAltitude.distance * 100) / 100,
        station: stations[nearestHighAltitude.id],
      };
    }
    // Fallback to nearest regular station (e.g., Pico de las Nieves on Gran Canaria - no local high altitude station)
    if (nearestRegular) {
      console.log(`[Station] High altitude station too far (${nearestHighAltitude?.distance.toFixed(1)}km), using fallback: ${stations[nearestRegular.id].name} (${nearestRegular.distance.toFixed(1)}km)`);
      return {
        stationId: nearestRegular.id,
        distance: Math.round(nearestRegular.distance * 100) / 100,
        station: stations[nearestRegular.id],
        isHighAltitudeFallback: true,
      };
    }
    return null;
  }

  // For regular locations: exclude high altitude stations
  if (excludeHighAltitude && nearestRegular) {
    return {
      stationId: nearestRegular.id,
      distance: Math.round(nearestRegular.distance * 100) / 100,
      station: stations[nearestRegular.id],
    };
  }

  // Include all stations
  const nearest = nearestRegular && nearestHighAltitude
    ? (nearestRegular.distance < nearestHighAltitude.distance ? nearestRegular : nearestHighAltitude)
    : nearestRegular || nearestHighAltitude;

  if (nearest) {
    return {
      stationId: nearest.id,
      distance: Math.round(nearest.distance * 100) / 100,
      station: stations[nearest.id],
    };
  }

  return null;
}

export interface NearbyStation {
  stationId: string;
  name: string;
  island: string;
  distance: number;
  latitude?: number;
  longitude?: number;
}

/**
 * Finds the 3 nearest stations to given coordinates, sorted by distance
 * @param excludeHighAltitude If true (default), excludes high altitude stations (Izaña, Roque de los Muchachos)
 */
export function findNearestStations(
  lat: number,
  lon: number,
  count: number = 3,
  excludeHighAltitude: boolean = true
): NearbyStation[] {
  const stations = locationsMapping.stations as Record<string, StationMapping>;

  const withDistance = Object.entries(stations)
    .filter(([_, station]) => !excludeHighAltitude || !station.isHighAltitude)
    .map(([id, station]) => ({
      stationId: id,
      name: station.name,
      island: station.island,
      distance: Math.round(haversineDistance(lat, lon, station.latitude, station.longitude) * 10) / 10,
      latitude: station.latitude,
      longitude: station.longitude,
    }));

  return withDistance
    .sort((a, b) => a.distance - b.distance)
    .slice(0, count);
}

// ─── INTELLIGENT INTERPOLATION ────────────────────────────────────────────────

const SINGLE_STATION_THRESHOLD_KM = 5; // Use single station if closer than 5km

/**
 * Calculates inverse distance weights for interpolation
 * Closer stations have higher weights
 * @param distances Array of distances in km
 * @returns Array of weights (sum = 1)
 */
function calculateDistanceWeights(distances: number[]): number[] {
  // Use inverse distance weighting (IDW)
  // Weight = 1 / distance^2 (squared for stronger locality)
  const inverseDistances = distances.map(d => 1 / Math.pow(Math.max(d, 0.1), 2));
  const sum = inverseDistances.reduce((a, b) => a + b, 0);
  return inverseDistances.map(w => w / sum);
}

// ─── INTERPOLATED MONTHLY STATS ──────────────────────────────────────────────

export interface InterpolatedMonthlyStatsResult {
  stats: MonthlyStats;
  stations: Array<{
    stationId: string;
    name: string;
    distance: number;
    weight: number;
    avg_wind: number;
    rain_days: number;
  }>;
  isSingleStation: boolean;
}

/**
 * Calculates interpolated monthly stats (wind, rain, temps) from nearest stations
 * - If closest station < 5km: uses only that station
 * - Otherwise: weighted average from 3 nearest stations
 */
export async function calculateInterpolatedMonthlyStats(
  targetLat: number,
  targetLon: number,
  month: number
): Promise<InterpolatedMonthlyStatsResult | null> {
  // Find 3 nearest stations
  const nearestStations = findNearestStations(targetLat, targetLon, 3);

  if (nearestStations.length === 0) {
    return null;
  }

  // Check if closest station is within threshold
  const closestStation = nearestStations[0];
  if (closestStation.distance < SINGLE_STATION_THRESHOLD_KM) {
    const allStats = await getMonthlyStats(closestStation.stationId);
    const stats = allStats.find(s => s.month === month);

    if (!stats) {
      return null;
    }

    return {
      stats,
      stations: [{
        stationId: closestStation.stationId,
        name: closestStation.name,
        distance: closestStation.distance,
        weight: 1,
        avg_wind: stats.avg_wind,
        rain_days: stats.rain_days,
      }],
      isSingleStation: true,
    };
  }

  // Fetch monthly stats from all 3 stations in parallel
  const statsPromises = nearestStations.map(station =>
    getMonthlyStats(station.stationId)
  );

  const results = await Promise.all(statsPromises);

  // Filter out stations with no data for the requested month
  const validResults: Array<{ station: NearbyStation; stats: MonthlyStats }> = [];
  results.forEach((allStats, index) => {
    const monthStats = allStats.find(s => s.month === month);
    if (monthStats && monthStats.total_days > 0) {
      validResults.push({
        station: nearestStations[index],
        stats: monthStats,
      });
    }
  });

  if (validResults.length === 0) {
    return null;
  }

  // If only one station has data, use it
  if (validResults.length === 1) {
    return {
      stats: validResults[0].stats,
      stations: [{
        stationId: validResults[0].station.stationId,
        name: validResults[0].station.name,
        distance: validResults[0].station.distance,
        weight: 1,
        avg_wind: validResults[0].stats.avg_wind,
        rain_days: validResults[0].stats.rain_days,
      }],
      isSingleStation: true,
    };
  }

  // Calculate weights based on distances
  const distances = validResults.map(r => r.station.distance);
  const weights = calculateDistanceWeights(distances);

  // Interpolate all monthly stats fields
  let interpolatedAvgTmax = 0;
  let interpolatedAvgTmin = 0;
  let interpolatedAvgPrecip = 0;
  let interpolatedAvgSol = 0;
  let interpolatedAvgWind = 0;
  let interpolatedSunChance = 0;
  let interpolatedRainDays = 0;
  let totalDays = 0;

  validResults.forEach((result, index) => {
    const w = weights[index];
    interpolatedAvgTmax += result.stats.avg_tmax * w;
    interpolatedAvgTmin += result.stats.avg_tmin * w;
    interpolatedAvgPrecip += result.stats.avg_precip * w;
    interpolatedAvgSol += result.stats.avg_sol * w;
    interpolatedAvgWind += result.stats.avg_wind * w;
    interpolatedSunChance += result.stats.sun_chance * w;
    interpolatedRainDays += result.stats.rain_days * w;
    totalDays += result.stats.total_days;
  });

  const interpolatedStats: MonthlyStats = {
    month,
    avg_tmax: Math.round(interpolatedAvgTmax * 10) / 10,
    avg_tmin: Math.round(interpolatedAvgTmin * 10) / 10,
    avg_precip: Math.round(interpolatedAvgPrecip * 10) / 10,
    avg_sol: Math.round(interpolatedAvgSol * 10) / 10,
    avg_wind: Math.round(interpolatedAvgWind * 10) / 10,
    sun_chance: Math.round(interpolatedSunChance),
    rain_days: Math.round(interpolatedRainDays * 10) / 10,
    total_days: Math.round(totalDays / validResults.length),
  };

  return {
    stats: interpolatedStats,
    stations: validResults.map((r, i) => ({
      stationId: r.station.stationId,
      name: r.station.name,
      distance: r.station.distance,
      weight: Math.round(weights[i] * 100) / 100,
      avg_wind: r.stats.avg_wind,
      rain_days: r.stats.rain_days,
    })),
    isSingleStation: false,
  };
}

// ─── INTERPOLATED LIVE WEATHER ────────────────────────────────────────────────

const LIVE_INTERPOLATION_THRESHOLD_KM = 10; // Use interpolation if nearest station > 10km

export interface InterpolatedLiveWeatherResult {
  data: LiveWeatherData;
  stations: Array<{
    stationId: string;
    name: string;
    distance: number;
    weight: number;
  }>;
  isSingleStation: boolean;
  isFromCache: boolean;
}

/**
 * Fetches and interpolates live weather data from nearest stations
 * - If closest station < 10km: uses only that station
 * - Otherwise: weighted average from 2-3 nearest stations
 * @param lat Target latitude
 * @param lon Target longitude
 * @param forceRefresh If true, bypass cache and fetch fresh data
 * @returns Interpolated live weather data, or null if all stations fail
 */
export async function interpolateLiveWeather(
  lat: number,
  lon: number,
  forceRefresh: boolean = false
): Promise<InterpolatedLiveWeatherResult | null> {
  // Find 3 nearest stations (exclude high altitude by default)
  const nearestStations = findNearestStations(lat, lon, 3, true);

  if (nearestStations.length === 0) {
    console.warn('[InterpolateLive] No nearby stations found');
    return null;
  }

  const closestStation = nearestStations[0];

  // If closest station is within threshold, use single station
  if (closestStation.distance < LIVE_INTERPOLATION_THRESHOLD_KM) {
    const result = await fetchLiveWeather(
      closestStation.latitude!,
      closestStation.longitude!,
      closestStation.stationId,
      forceRefresh
    );

    if (!result) {
      return null;
    }

    return {
      data: result.data,
      stations: [{
        stationId: closestStation.stationId,
        name: closestStation.name,
        distance: closestStation.distance,
        weight: 1,
      }],
      isSingleStation: true,
      isFromCache: result.isFromCache,
    };
  }

  // Fetch live weather from all nearest stations in parallel
  console.log(`[InterpolateLive] Location ${closestStation.distance.toFixed(1)}km from nearest station, using interpolation`);

  // Sky condition (icon/label) is taken at the location itself, not at the closest station:
  // stations can be 20+ km away with different cloud (e.g. Playa Blanca: partly cloudy vs
  // overcast at Lanzarote airport), which also contradicted the 10-day forecast for the place.
  const locationConditionPromise = fetchWeatherAPICondition(lat, lon);
  const withLocationCondition = async (data: LiveWeatherData): Promise<LiveWeatherData> => {
    const loc = await locationConditionPromise;
    return loc
      ? { ...data, weatherCode: loc.weatherCode, condition: loc.condition, conditionLabelKey: loc.conditionLabelKey }
      : data;
  };

  const weatherPromises = nearestStations.map(station =>
    fetchLiveWeather(
      station.latitude!,
      station.longitude!,
      station.stationId,
      forceRefresh
    ).then(result => ({ station, result }))
  );

  const results = await Promise.all(weatherPromises);

  // Filter out stations with no data
  const validResults = results.filter(r => r.result !== null) as Array<{
    station: NearbyStation;
    result: LiveWeatherResult;
  }>;

  if (validResults.length === 0) {
    console.warn('[InterpolateLive] All stations failed');
    return null;
  }

  // If only one station has data, use it directly
  if (validResults.length === 1) {
    return {
      data: await withLocationCondition(validResults[0].result.data),
      stations: [{
        stationId: validResults[0].station.stationId,
        name: validResults[0].station.name,
        distance: validResults[0].station.distance,
        weight: 1,
      }],
      isSingleStation: true,
      isFromCache: validResults[0].result.isFromCache,
    };
  }

  // Calculate weights based on distances
  const distances = validResults.map(r => r.station.distance);
  const weights = calculateDistanceWeights(distances);

  // Interpolate weather data (numeric values only)
  // Condition comes from the location itself (fallback: closest station)
  let interpolatedTemp = 0;
  let interpolatedHumidity = 0;
  let interpolatedWindSpeed = 0;
  let interpolatedWindGusts = 0;
  let gustsCount = 0;
  let interpolatedPrecip = 0;
  let precipCount = 0;

  // Closest station's condition — fallback if the location's own condition is unavailable
  const primaryData = validResults[0].result.data;

  validResults.forEach((r, index) => {
    const w = weights[index];
    const data = r.result.data;

    interpolatedTemp += data.temperature * w;
    interpolatedHumidity += data.humidity * w;
    interpolatedWindSpeed += data.windSpeed * w;

    if (data.windGusts !== undefined) {
      interpolatedWindGusts += data.windGusts * w;
      gustsCount++;
    }

    if (data.precipitation !== undefined) {
      interpolatedPrecip += data.precipitation * w;
      precipCount++;
    }
  });

  const interpolatedData: LiveWeatherData = await withLocationCondition({
    temperature: Math.round(interpolatedTemp),
    humidity: Math.round(interpolatedHumidity),
    windSpeed: Math.round(interpolatedWindSpeed),
    windGusts: gustsCount > 0 ? Math.round(interpolatedWindGusts) : undefined,
    precipitation: precipCount > 0 ? Math.round(interpolatedPrecip * 10) / 10 : undefined,
    weatherCode: primaryData.weatherCode,
    condition: primaryData.condition,
    conditionLabelKey: primaryData.conditionLabelKey,
    timestamp: primaryData.timestamp,
  });

  const stationNames = validResults.map(r => r.station.name).join(', ');
  console.log(`[InterpolateLive] Interpolated from ${validResults.length} stations: ${stationNames}`);

  return {
    data: interpolatedData,
    stations: validResults.map((r, i) => ({
      stationId: r.station.stationId,
      name: r.station.name,
      distance: r.station.distance,
      weight: Math.round(weights[i] * 100) / 100,
    })),
    isSingleStation: false,
    isFromCache: validResults.some(r => r.result.isFromCache),
  };
}

/**
 * Haversine formula to calculate distance between two points
 */
function haversineDistance(
  lat1: number,
  lon1: number,
  lat2: number,
  lon2: number
): number {
  const R = 6371; // Earth's radius in kilometers
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);

  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) * Math.sin(dLon / 2);

  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));

  return R * c;
}

function toRad(deg: number): number {
  return deg * (Math.PI / 180);
}

/**
 * Weekly sun chance data
 */
export interface WeeklyBestPeriod {
  weekStart: number; // day of year (1-365)
  weekEnd: number;
  startDay: number; // day of month (1-31)
  startMonth: number; // month index (0-11)
  endDay: number; // day of month (1-31)
  endMonth: number; // month index (0-11)
  sunChance: number;
  avgTmax: number;
}

/**
 * Gets the best weeks for visiting a station based on historical sun chance data
 * Analyzes data in 7-day windows and returns top 3 sunniest periods
 */
export async function getBestWeeksForStation(stationId: string): Promise<WeeklyBestPeriod[]> {
  const station = locationsMapping.stations[stationId as keyof typeof locationsMapping.stations];
  const isNorthern = station?.isNorthern ?? false;

  const tenYearsAgo = new Date();
  tenYearsAgo.setFullYear(tenYearsAgo.getFullYear() - 10);

  let data;
  try {
    const result = await supabase
      .from('weather_data')
      .select('date, sol, precip, tmax')
      .eq('station_id', stationId)
      .gte('date', tenYearsAgo.toISOString().split('T')[0]);

    if (result.error) {
      console.warn('[Offline] Cannot fetch best weeks data:', result.error.message);
      return [];
    }
    data = result.data;
  } catch (error) {
    console.warn('[Offline] Network error fetching best weeks data');
    return [];
  }

  if (!data || data.length === 0) {
    return [];
  }

  // Group data by day of year (1-365)
  const dayOfYearData: Map<number, { sunny: number; total: number; tmaxSum: number; tmaxCount: number }> = new Map();

  const hasSolData = data.some((row) => row.sol !== null);

  data.forEach((row) => {
    const date = new Date(row.date);
    const dayOfYear = Math.floor((date.getTime() - new Date(date.getFullYear(), 0, 0).getTime()) / (1000 * 60 * 60 * 24));

    if (!dayOfYearData.has(dayOfYear)) {
      dayOfYearData.set(dayOfYear, { sunny: 0, total: 0, tmaxSum: 0, tmaxCount: 0 });
    }

    const dayData = dayOfYearData.get(dayOfYear)!;
    dayData.total++;

    const isSunny = hasSolData
      ? row.sol !== null && row.sol > MIN_SUN_HOURS && (row.precip === null || row.precip <= MAX_PRECIP)
      : row.precip === null || row.precip <= MAX_PRECIP;

    if (isSunny) {
      dayData.sunny += isNorthern && !hasSolData ? NORTHERN_MULTIPLIER : 1;
    }

    if (row.tmax !== null) {
      dayData.tmaxSum += row.tmax;
      dayData.tmaxCount++;
    }
  });

  // Calculate 7-day rolling averages for each week
  const weeklyData: { start: number; sunChance: number; avgTmax: number; score: number }[] = [];

  for (let startDay = 1; startDay <= 358; startDay += 7) {
    let totalSunny = 0;
    let totalDays = 0;
    let tmaxSum = 0;
    let tmaxCount = 0;

    for (let d = startDay; d < startDay + 7 && d <= 365; d++) {
      const dayData = dayOfYearData.get(d);
      if (dayData) {
        totalSunny += dayData.sunny;
        totalDays += dayData.total;
        tmaxSum += dayData.tmaxSum;
        tmaxCount += dayData.tmaxCount;
      }
    }

    if (totalDays > 0) {
      const sunChance = Math.round((totalSunny / totalDays) * 100);
      const avgTmax = tmaxCount > 0 ? Math.round((tmaxSum / tmaxCount) * 10) / 10 : 0;

      // Calculate weighted score
      let score = sunChance * 1.5; // Sun chance is primary factor (weight: 1.5)

      // Temperature bonus: ideal range 24-27°C gets max bonus
      if (avgTmax >= 24 && avgTmax <= 27) {
        score += 20; // Perfect temperature bonus
      } else if (avgTmax >= 22 && avgTmax <= 29) {
        score += 10; // Good temperature bonus
      } else if (avgTmax < 20 || avgTmax > 32) {
        score -= 10; // Too cold or too hot penalty
      }

      weeklyData.push({
        start: startDay,
        sunChance,
        avgTmax,
        score,
      });
    }
  }

  // Sort by sun chance first, then by temperature when sun chance is equal
  const topWeeks = weeklyData
    .sort((a, b) => {
      // Primary sort: sun chance (higher = better)
      if (a.sunChance !== b.sunChance) {
        return b.sunChance - a.sunChance;
      }
      // Secondary sort: temperature (higher = better for tourists)
      return b.avgTmax - a.avgTmax;
    })
    .slice(0, 3);

  // Convert day of year to raw date components (formatting done in UI layer)
  return topWeeks.map((week) => {
    const startDate = new Date(2024, 0, week.start);
    const endDate = new Date(2024, 0, week.start + 6);

    return {
      weekStart: week.start,
      weekEnd: week.start + 6,
      startDay: startDate.getDate(),
      startMonth: startDate.getMonth(),
      endDay: endDate.getDate(),
      endMonth: endDate.getMonth(),
      sunChance: week.sunChance,
      avgTmax: week.avgTmax,
    };
  });
}

// ─── DAY/NIGHT DETECTION ──────────────────────────────────────────────────────

/**
 * Approximate sunset hours for Canary Islands by month (local time)
 * Based on Atlantic/Canary timezone (UTC+0 winter, UTC+1 summer)
 */
const CANARY_SUNSET_HOURS: Record<number, number> = {
  1: 18.25,  // January: ~18:15
  2: 18.75,  // February: ~18:45
  3: 19.25,  // March: ~19:15
  4: 20.25,  // April: ~20:15 (after DST)
  5: 20.75,  // May: ~20:45
  6: 21.25,  // June: ~21:15
  7: 21.25,  // July: ~21:15
  8: 20.75,  // August: ~20:45
  9: 20.0,   // September: ~20:00
  10: 19.25, // October: ~19:15
  11: 18.25, // November: ~18:15
  12: 18.0,  // December: ~18:00
};

const CANARY_SUNRISE_HOURS: Record<number, number> = {
  1: 7.75,   // January: ~07:45
  2: 7.5,    // February: ~07:30
  3: 7.0,    // March: ~07:00
  4: 7.25,   // April: ~07:15 (after DST)
  5: 7.0,    // May: ~07:00
  6: 7.0,    // June: ~07:00
  7: 7.25,   // July: ~07:15
  8: 7.5,    // August: ~07:30
  9: 7.75,   // September: ~07:45
  10: 8.0,   // October: ~08:00
  11: 7.5,   // November: ~07:30
  12: 7.75,  // December: ~07:45
};

/**
 * Gets current hour and month in Canary Islands timezone
 * Uses Intl.DateTimeFormat for reliable cross-platform timezone conversion
 */
function getCanaryTime(): { hour: number; month: number } {
  const now = new Date();
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Atlantic/Canary',
    hour: 'numeric',
    minute: 'numeric',
    month: 'numeric',
    hour12: false,
  });

  const parts = formatter.formatToParts(now);
  let hour = 0;
  let minute = 0;
  let month = 1;

  for (const part of parts) {
    if (part.type === 'hour') hour = parseInt(part.value, 10);
    if (part.type === 'minute') minute = parseInt(part.value, 10);
    if (part.type === 'month') month = parseInt(part.value, 10);
  }

  return { hour: hour + minute / 60, month };
}

/**
 * Checks if current time is nighttime in Canary Islands
 * Uses month-based sunrise/sunset approximations for accuracy
 */
function isNightTime(): boolean {
  const { hour, month } = getCanaryTime();

  const sunrise = CANARY_SUNRISE_HOURS[month] ?? 7;
  const sunset = CANARY_SUNSET_HOURS[month] ?? 19;

  return hour < sunrise || hour >= sunset;
}

/**
 * Refreshes day/night condition based on current time
 * Used when returning cached data to ensure icons match current time of day
 */
function refreshDayNightCondition(data: LiveWeatherData): LiveWeatherData {
  const isNight = isNightTime();
  let { condition, conditionLabelKey } = data;

  // Convert day conditions to night if it's currently night
  if (isNight) {
    if (condition === 'sunny') {
      condition = 'clear-night';
      conditionLabelKey = 'clearNight';
    } else if (condition === 'partly-sunny') {
      condition = 'partly-cloudy-night';
      conditionLabelKey = 'partlyCloudyNight';
    }
  } else {
    // Convert night conditions to day if it's currently day
    if (condition === 'clear-night') {
      condition = 'sunny';
      conditionLabelKey = 'clearSky';
    } else if (condition === 'partly-cloudy-night') {
      condition = 'partly-sunny';
      conditionLabelKey = 'partlyCloudy';
    }
  }

  // Return updated data if condition changed, otherwise return original
  if (condition !== data.condition) {
    return { ...data, condition, conditionLabelKey };
  }
  return data;
}

// ─── WMO WEATHER CODE MAPPING ─────────────────────────────────────────────────

interface WmoMapping {
  condition: WeatherCondition;
  labelKey: string; // i18n key for translation
}

/**
 * WMO Weather interpretation codes (WW)
 * https://open-meteo.com/en/docs#weathervariables
 * labelKey maps to weather.* keys in i18n
 */
const WMO_CODE_MAP: Record<number, WmoMapping> = {
  // Clear sky
  0: { condition: 'sunny', labelKey: 'clearSky' },

  // Mainly clear, partly cloudy, and overcast
  1: { condition: 'sunny', labelKey: 'mainlyClear' },
  2: { condition: 'partly-sunny', labelKey: 'partlyCloudy' },
  3: { condition: 'cloudy', labelKey: 'overcast' },

  // Fog and depositing rime fog
  45: { condition: 'foggy', labelKey: 'fog' },
  48: { condition: 'foggy', labelKey: 'rimeFog' },

  // Drizzle: Light, moderate, and dense intensity
  51: { condition: 'rainy', labelKey: 'lightDrizzle' },
  53: { condition: 'rainy', labelKey: 'drizzle' },
  55: { condition: 'rainy', labelKey: 'denseDrizzle' },

  // Freezing Drizzle: Light and dense intensity
  56: { condition: 'rainy', labelKey: 'freezingDrizzle' },
  57: { condition: 'rainy', labelKey: 'denseFreezingDrizzle' },

  // Rain: Slight, moderate and heavy intensity
  61: { condition: 'rainy', labelKey: 'lightRain' },
  63: { condition: 'rainy', labelKey: 'rain' },
  65: { condition: 'rainy', labelKey: 'heavyRain' },

  // Freezing Rain: Light and heavy intensity
  66: { condition: 'rainy', labelKey: 'freezingRain' },
  67: { condition: 'rainy', labelKey: 'heavyFreezingRain' },

  // Snow fall: Slight, moderate, and heavy intensity
  71: { condition: 'snowy', labelKey: 'lightSnow' },
  73: { condition: 'snowy', labelKey: 'snow' },
  75: { condition: 'snowy', labelKey: 'heavySnow' },

  // Snow grains
  77: { condition: 'snowy', labelKey: 'snowGrains' },

  // Rain showers: Slight, moderate, and violent
  80: { condition: 'rainy', labelKey: 'showers' },
  81: { condition: 'rainy', labelKey: 'showers' },
  82: { condition: 'rainy', labelKey: 'violentShowers' },

  // Snow showers slight and heavy
  85: { condition: 'snowy', labelKey: 'snowShowers' },
  86: { condition: 'snowy', labelKey: 'heavySnowShowers' },

  // Thunderstorm: Slight or moderate / with slight and heavy hail
  95: { condition: 'stormy', labelKey: 'thunderstorm' },
  96: { condition: 'stormy', labelKey: 'thunderstormHail' },
  99: { condition: 'stormy', labelKey: 'severeThunderstorm' },
};

/**
 * Maps WMO weather code to condition and labelKey
 * @param code WMO weather code
 * @param isNight Whether it's currently nighttime (affects sunny -> clear-night mapping)
 */
function mapWmoCode(code: number, isNight: boolean = false): WmoMapping {
  const mapping = WMO_CODE_MAP[code] ?? { condition: 'cloudy', labelKey: 'unknown' };

  // Convert sunny conditions to night variants when it's dark
  if (isNight) {
    if (mapping.condition === 'sunny') {
      return { condition: 'clear-night', labelKey: 'clearNight' };
    }
    if (mapping.condition === 'partly-sunny') {
      return { condition: 'partly-cloudy-night', labelKey: 'partlyCloudyNight' };
    }
  }

  return mapping;
}

// ─── THRESHOLDS ───────────────────────────────────────────────────────────────

const GUSTS_WINDY_THRESHOLD = 35; // km/h - threshold for wind warning color and station discrepancy detection

/**
 * Detects "Lluvia de Barro" (Mud Rain) - unique Canary Islands phenomenon
 * Occurs when Saharan dust (Calima) combines with rainfall
 *
 * @param pm10 PM10 dust concentration (µg/m³)
 * @param precipitation Current precipitation in mm
 * @returns true if conditions indicate mud rain
 */
function detectMuddyRain(pm10?: number, precipitation?: number): boolean {
  return (
    pm10 !== undefined &&
    pm10 > PM10_CALIMA_THRESHOLD &&
    precipitation !== undefined &&
    precipitation > 0
  );
}

// ─── API KEYS ─────────────────────────────────────────────────────────────────

const AEMET_API_KEY = process.env.EXPO_PUBLIC_AEMET_API_KEY || '';
const WEATHERAPI_KEY = process.env.EXPO_PUBLIC_WEATHERAPI_KEY || '';
const WAQI_TOKEN = process.env.EXPO_PUBLIC_WAQI_TOKEN || '';

// ─── AEMET API HELPER ─────────────────────────────────────────────────────────

/**
 * Generic helper for AEMET's two-step API pattern:
 * 1. Fetch meta URL → get datos URL
 * 2. Fetch datos URL → get actual data
 *
 * @param endpoint AEMET API endpoint (full URL)
 * @param logPrefix Prefix for console logs (e.g., '[AEMET]', '[CoastalAlerts]')
 * @param timeoutMs Request timeout in milliseconds
 * @returns Parsed JSON data or null on error
 */
async function fetchAemetWithDataUrl<T>(
  endpoint: string,
  logPrefix: string = '[AEMET]',
  timeoutMs: number = 10000
): Promise<T | null> {
  if (!AEMET_API_KEY) {
    console.warn(`${logPrefix} No API key configured`);
    return null;
  }

  try {
    // Step 1: Get data URL from AEMET API
    const controller1 = new AbortController();
    const timeoutId1 = setTimeout(() => controller1.abort(), timeoutMs);

    const metaResponse = await fetch(endpoint, {
      method: 'GET',
      headers: {
        'api_key': AEMET_API_KEY,
        'Accept': 'application/json',
      },
      signal: controller1.signal,
    });

    clearTimeout(timeoutId1);

    if (!metaResponse.ok) {
      console.warn(`${logPrefix} Meta request failed: ${metaResponse.status}`);
      return null;
    }

    const metaData = await metaResponse.json();

    // Handle different response formats (some endpoints use estado/datos, others just datos)
    const datosUrl = metaData.datos;
    if (!datosUrl) {
      console.warn(`${logPrefix} No data URL in response`);
      return null;
    }

    // For Meteoalerta, check estado
    if (metaData.estado !== undefined && metaData.estado !== 200) {
      console.warn(`${logPrefix} API returned estado: ${metaData.estado}`);
      return null;
    }

    // Step 2: Fetch actual data from datos URL
    const controller2 = new AbortController();
    const timeoutId2 = setTimeout(() => controller2.abort(), timeoutMs);

    const dataResponse = await fetch(datosUrl, {
      method: 'GET',
      headers: {
        'Accept': 'application/json',
      },
      signal: controller2.signal,
    });

    clearTimeout(timeoutId2);

    if (!dataResponse.ok) {
      console.warn(`${logPrefix} Data request failed: ${dataResponse.status}`);
      return null;
    }

    return await dataResponse.json() as T;
  } catch (error) {
    if (error instanceof Error) {
      if (error.name === 'AbortError') {
        console.warn(`${logPrefix} Request timed out`);
      } else {
        console.warn(`${logPrefix} Error:`, error.message);
      }
    }
    return null;
  }
}

// ─── AEMET LIVE WEATHER (Primary source - official Spanish weather service) ───

interface AemetObservation {
  idema: string;      // Station ID
  fint: string;       // Timestamp (ISO format)
  ta?: number;        // Temperature (°C)
  hr?: number;        // Relative humidity (%)
  vv?: number;        // Wind speed (km/h) - average
  vmax?: number;      // Wind gusts (km/h) - maximum
  dv?: number;        // Wind direction (degrees)
  prec?: number;      // Precipitation (mm)
  vis?: number;       // Visibility (km)
  pres?: number;      // Pressure (hPa)
}

// AEMET only enriches the live card, so don't keep the user waiting when its server hangs
// (31.12.2026: connections timed out instead of returning an error).
const AEMET_LIVE_TIMEOUT_MS = 4000;

/**
 * Fetches live weather data directly from AEMET API
 * Returns the most recent observation for a given station
 * @param stationId AEMET station ID (e.g., "C430E" for Izaña)
 */
async function fetchAemetLiveWeather(
  stationId: string
): Promise<{ data: LiveWeatherData; timestamp: string } | null> {
  const endpoint = `https://opendata.aemet.es/opendata/api/observacion/convencional/datos/estacion/${stationId}`;
  const observations = await fetchAemetWithDataUrl<AemetObservation[]>(endpoint, '[AEMET]', AEMET_LIVE_TIMEOUT_MS);

  if (!observations || observations.length === 0) {
    console.warn('[AEMET] No observations available');
    return null;
  }

  // Get the most recent observation (last in array)
  const latest = observations[observations.length - 1];

  // Some stations report a fresh observation with no temperature/humidity sensor
  // value (seen at mainland stations, e.g. Alicante). Coercing those to 0 would
  // overwrite the correct WeatherAPI reading with a bogus 0°C / 0%, so skip
  // enrichment entirely and let the caller keep its primary value.
  if (latest.ta == null || latest.hr == null) {
    console.warn(`[AEMET] Observation missing temperature/humidity, skipping (${latest.fint})`);
    return null;
  }

  // Default condition (will be overwritten by Open-Meteo in hybrid mode)
  const isNight = isNightTime();
  let condition: WeatherCondition = isNight ? 'clear-night' : 'sunny';
  let labelKey = isNight ? 'clearNight' : 'clearSky';
  let weatherCode = 0;

  // Only use AEMET for rain detection (precipitation sensor) and fog (visibility)
  if (latest.prec !== undefined && latest.prec > 0) {
    condition = 'rainy';
    labelKey = latest.prec > 5 ? 'heavyRain' : 'lightRain';
    weatherCode = latest.prec > 5 ? 65 : 61;
  } else if (latest.vis !== undefined && latest.vis < 1) {
    condition = 'foggy';
    labelKey = 'fog';
    weatherCode = 45;
  }

  const weatherData: LiveWeatherData = {
    temperature: latest.ta !== undefined ? Math.round(latest.ta) : 0,
    humidity: latest.hr !== undefined ? Math.round(latest.hr) : 0,
    windSpeed: latest.vv !== undefined ? Math.round(latest.vv) : 0,
    windGusts: latest.vmax !== undefined ? Math.round(latest.vmax) : undefined,
    precipitation: latest.prec !== undefined ? latest.prec : undefined,
    weatherCode,
    condition,
    conditionLabelKey: labelKey,
    timestamp: latest.fint,
  };

  console.log(`[AEMET] Live data: ${weatherData.temperature}°C, wind ${weatherData.windSpeed} km/h, gusts ${weatherData.windGusts ?? 'N/A'} km/h (${latest.fint})`);

  return { data: weatherData, timestamp: latest.fint };
}

// ─── LIVE WEATHER (Open-Meteo API - Fallback) ─────────────────────────────────

interface OpenMeteoResponse {
  current: {
    time: string;
    temperature_2m: number;
    relative_humidity_2m: number;
    weather_code: number;
    wind_speed_10m: number;
    wind_gusts_10m?: number;
    precipitation?: number;
    is_day: number; // 1 = day, 0 = night
  };
}

// ─── OPEN-METEO CONDITION FETCH ───────────────────────────────────────────────

interface OpenMeteoConditionResult {
  weatherCode: number;
  condition: WeatherCondition;
  conditionLabelKey: string;
  isNight: boolean;
  windSpeed?: number;
  windGusts?: number;
  temperature?: number;
  humidity?: number;
}

/**
 * Fetches weather condition from Open-Meteo API
 * Used to get accurate cloud cover/condition data (satellite-based)
 */
async function fetchOpenMeteoCondition(lat: number, lon: number): Promise<OpenMeteoConditionResult | null> {
  const TIMEOUT_MS = 8000;

  try {
    const url = `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}&current=weather_code,is_day,wind_speed_10m,wind_gusts_10m,temperature_2m,relative_humidity_2m&timezone=auto`;

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), TIMEOUT_MS);

    const response = await fetch(url, {
      method: 'GET',
      headers: { 'Accept': 'application/json' },
      signal: controller.signal,
    });

    clearTimeout(timeoutId);

    if (!response.ok) {
      console.warn(`[Open-Meteo] API error: ${response.status}`);
      return null;
    }

    const data: OpenMeteoResponse = await response.json();

    if (!data.current) {
      console.warn('[Open-Meteo] No current data');
      return null;
    }

    const isNight = data.current.is_day === 0;
    const { condition, labelKey } = mapWmoCode(data.current.weather_code, isNight);

    console.log(`[Open-Meteo] ${condition} (WMO ${data.current.weather_code}), ${Math.round(data.current.temperature_2m)}°C, wind ${Math.round(data.current.wind_speed_10m)} km/h`);

    return {
      weatherCode: data.current.weather_code,
      condition,
      conditionLabelKey: labelKey,
      isNight,
      windSpeed: data.current.wind_speed_10m !== undefined ? Math.round(data.current.wind_speed_10m) : undefined,
      windGusts: data.current.wind_gusts_10m !== undefined ? Math.round(data.current.wind_gusts_10m) : undefined,
      temperature: data.current.temperature_2m !== undefined ? Math.round(data.current.temperature_2m) : undefined,
      humidity: data.current.relative_humidity_2m !== undefined ? Math.round(data.current.relative_humidity_2m) : undefined,
    };
  } catch (error) {
    if (error instanceof Error && error.name === 'AbortError') {
      console.warn('[Open-Meteo] Request timed out');
    } else {
      console.warn('[Open-Meteo] Error:', error);
    }
    return null;
  }
}

// ─── WEATHERAPI.COM CONDITION FETCH (Primary) ─────────────────────────────────

interface WeatherAPIResponse {
  current: {
    temp_c: number;
    humidity: number;
    wind_kph: number;
    gust_kph: number;
    cloud: number;
    precip_mm: number;
    is_day: number;
    condition: {
      text: string;
      code: number;
    };
  };
}

/**
 * Maps WeatherAPI condition code to our internal WeatherCondition
 * WeatherAPI codes: https://www.weatherapi.com/docs/weather_conditions.json
 */
// Below this WeatherAPI precip reading (mm) we treat it as "not actually raining"
const NEGLIGIBLE_PRECIP_MM = 0.1;
// Light rain/drizzle codes AT the location — corrected to no-rain only when precip is
// negligible. (Code 1063 "patchy rain nearby" is handled separately above, always by cloud.)
const LIGHT_PATCHY_RAIN_CODES = [1150, 1153, 1168, 1171, 1180, 1183];

function mapWeatherAPICode(
  code: number,
  isNight: boolean,
  precipMm?: number,
  cloud?: number
): { condition: WeatherCondition; labelKey: string } {
  // Clear/Sunny
  if (code === 1000) {
    return isNight
      ? { condition: 'clear-night', labelKey: 'clearNight' }
      : { condition: 'sunny', labelKey: 'clearSky' };
  }

  // Code 1063 = "Patchy rain nearby": rain in the vicinity, not at the point. WeatherAPI
  // reports a trace precip value (0–0.2mm) that flaps around zero, so even a strict precip
  // threshold still leaks false "light rain" on clear days (e.g. Caleta de Fuste: 0.11mm,
  // cloud 55%, hot & sunny). Always classify by cloud cover, never show rain for this code.
  if (code === 1063) {
    if (cloud !== undefined && cloud >= 70) {
      return { condition: 'cloudy', labelKey: 'overcast' };
    }
    return isNight
      ? { condition: 'partly-cloudy-night', labelKey: 'partlyCloudyNight' }
      : { condition: 'partly-sunny', labelKey: 'partlyCloudy' };
  }

  // Correction: WeatherAPI's light/"patchy rain nearby" codes often report no actual
  // precipitation at the location. When its own precip reading is negligible, classify by
  // cloud cover instead of showing false rain (e.g. Las Palmas: code 1063, precip 0.01mm,
  // cloud 25% at night → moon behind light clouds, not "light rain").
  if (LIGHT_PATCHY_RAIN_CODES.includes(code) && precipMm !== undefined && precipMm < NEGLIGIBLE_PRECIP_MM) {
    if (cloud !== undefined && cloud >= 70) {
      return { condition: 'cloudy', labelKey: 'overcast' };
    }
    return isNight
      ? { condition: 'partly-cloudy-night', labelKey: 'partlyCloudyNight' }
      : { condition: 'partly-sunny', labelKey: 'partlyCloudy' };
  }

  // Partly cloudy
  if (code === 1003) {
    return isNight
      ? { condition: 'partly-cloudy-night', labelKey: 'partlyCloudyNight' }
      : { condition: 'partly-sunny', labelKey: 'partlyCloudy' };
  }

  // Cloudy - grey cloud icon, so the label must say cloudy too (was "partly sunny")
  if (code === 1006) {
    return { condition: 'cloudy', labelKey: 'cloudy' };
  }

  // Overcast
  if (code === 1009) {
    return { condition: 'cloudy', labelKey: 'overcast' };
  }

  // Mist/Fog
  if (code === 1030 || code === 1135 || code === 1147) {
    return { condition: 'foggy', labelKey: 'fog' };
  }

  // Drizzle/Light rain (1150, 1153, 1168, 1171, 1180, 1183). Code 1063 handled above.
  if ([1150, 1153, 1168, 1171, 1180, 1183].includes(code)) {
    return { condition: 'rainy', labelKey: 'lightRain' };
  }

  // Rain (1186, 1189, 1192, 1195, 1240, 1243, 1246)
  if ([1186, 1189, 1240, 1243].includes(code)) {
    return { condition: 'rainy', labelKey: 'rain' };
  }

  // Heavy rain
  if ([1192, 1195, 1246].includes(code)) {
    return { condition: 'rainy', labelKey: 'heavyRain' };
  }

  // Snow (1066, 1114, 1117, 1210, 1213, 1216, 1219, 1222, 1225, 1255, 1258)
  if ([1066, 1210, 1213, 1255].includes(code)) {
    return { condition: 'snowy', labelKey: 'lightSnow' };
  }
  if ([1114, 1216, 1219].includes(code)) {
    return { condition: 'snowy', labelKey: 'snow' };
  }
  if ([1117, 1222, 1225, 1258].includes(code)) {
    return { condition: 'snowy', labelKey: 'heavySnow' };
  }

  // Sleet/Ice (1069, 1072, 1198, 1201, 1204, 1207, 1237, 1249, 1252, 1261, 1264)
  if ([1069, 1072, 1198, 1201, 1204, 1207, 1237, 1249, 1252, 1261, 1264].includes(code)) {
    return { condition: 'rainy', labelKey: 'freezingRain' };
  }

  // Thunderstorm (1087, 1273, 1276, 1279, 1282)
  if (code === 1087) {
    return { condition: 'stormy', labelKey: 'thunderstorm' };
  }
  if ([1273, 1276].includes(code)) {
    return { condition: 'stormy', labelKey: 'thunderstorm' };
  }
  if ([1279, 1282].includes(code)) {
    return { condition: 'stormy', labelKey: 'thunderstormHail' };
  }

  // Unknown/unmapped codes (e.g. 1021 "Dust storm" — La Restinga 05.12.2026, cloud 7%
  // shown as overcast): classify by cloud cover. Dust itself has its own Calima alert.
  if (cloud !== undefined) {
    if (cloud < 20) {
      return isNight
        ? { condition: 'clear-night', labelKey: 'clearNight' }
        : { condition: 'sunny', labelKey: 'clearSky' };
    }
    if (cloud < 70) {
      return isNight
        ? { condition: 'partly-cloudy-night', labelKey: 'partlyCloudyNight' }
        : { condition: 'partly-sunny', labelKey: 'partlyCloudy' };
    }
  }

  // Default: cloudy
  return { condition: 'cloudy', labelKey: 'overcast' };
}

/**
 * Fetches weather condition from WeatherAPI.com (primary source)
 * More accurate than Open-Meteo as it aggregates multiple data sources
 */
async function fetchWeatherAPICondition(lat: number, lon: number): Promise<OpenMeteoConditionResult | null> {
  if (!WEATHERAPI_KEY) {
    console.warn('[WeatherAPI] No API key configured, falling back to Open-Meteo');
    return null;
  }

  const TIMEOUT_MS = 8000;

  try {
    const url = `https://api.weatherapi.com/v1/current.json?key=${WEATHERAPI_KEY}&q=${lat},${lon}&aqi=no`;

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), TIMEOUT_MS);

    const response = await fetch(url, {
      method: 'GET',
      headers: { 'Accept': 'application/json' },
      signal: controller.signal,
    });

    clearTimeout(timeoutId);

    if (!response.ok) {
      console.warn(`[WeatherAPI] API error: ${response.status}`);
      return null;
    }

    const data: WeatherAPIResponse = await response.json();

    if (!data.current) {
      console.warn('[WeatherAPI] No current data');
      return null;
    }

    const isNight = data.current.is_day === 0;
    const { condition, labelKey } = mapWeatherAPICode(
      data.current.condition.code,
      isNight,
      data.current.precip_mm,
      data.current.cloud
    );

    console.log(`[WeatherAPI] ${data.current.condition.text} (code ${data.current.condition.code}), ${Math.round(data.current.temp_c)}°C, wind ${Math.round(data.current.wind_kph)} km/h, gusts ${Math.round(data.current.gust_kph)} km/h, humidity ${data.current.humidity}%, precip ${data.current.precip_mm}mm, cloud ${data.current.cloud}%`);
    if (LIGHT_PATCHY_RAIN_CODES.includes(data.current.condition.code) && data.current.precip_mm < NEGLIGIBLE_PRECIP_MM) {
      console.log(`[WeatherAPI] Correcting false rain (code ${data.current.condition.code}, precip ${data.current.precip_mm}mm) → ${condition}`);
    }

    return {
      weatherCode: data.current.condition.code,
      condition,
      conditionLabelKey: labelKey,
      isNight,
      windSpeed: Math.round(data.current.wind_kph),
      windGusts: Math.round(data.current.gust_kph),
      temperature: Math.round(data.current.temp_c),
      humidity: data.current.humidity,
    };
  } catch (error) {
    if (error instanceof Error && error.name === 'AbortError') {
      console.warn('[WeatherAPI] Request timed out');
    } else {
      console.warn('[WeatherAPI] Error:', error);
    }
    return null;
  }
}

// Mock data for development/testing when API is unavailable
const MOCK_WEATHER_DATA: LiveWeatherData[] = [
  { temperature: 24, humidity: 65, windSpeed: 12, weatherCode: 0, condition: 'sunny', conditionLabelKey: 'clearSky', timestamp: new Date().toISOString() },
  { temperature: 22, humidity: 70, windSpeed: 18, weatherCode: 1, condition: 'sunny', conditionLabelKey: 'mainlyClear', timestamp: new Date().toISOString() },
  { temperature: 20, humidity: 75, windSpeed: 15, weatherCode: 2, condition: 'partly-sunny', conditionLabelKey: 'partlyCloudy', timestamp: new Date().toISOString() },
  { temperature: 19, humidity: 80, windSpeed: 20, weatherCode: 3, condition: 'cloudy', conditionLabelKey: 'overcast', timestamp: new Date().toISOString() },
  { temperature: 18, humidity: 85, windSpeed: 25, weatherCode: 61, condition: 'rainy', conditionLabelKey: 'lightRain', timestamp: new Date().toISOString() },
];

function getMockWeatherData(): LiveWeatherData {
  // Return random mock data for variety
  const randomIndex = Math.floor(Math.random() * MOCK_WEATHER_DATA.length);
  return { ...MOCK_WEATHER_DATA[randomIndex], timestamp: new Date().toISOString() };
}

// Set to true to always use mock data (for UI development)
const USE_MOCK_DATA = __DEV__ && false; // Change to true to force mock data

/**
 * Result from fetchLiveWeather including cache status
 */
export interface LiveWeatherResult {
  data: LiveWeatherData;
  isFromCache: boolean;
}

// °C gap between WeatherAPI and Open-Meteo above which WeatherAPI is treated as wrong
// (only checked when no fresh AEMET sensor reading is available)
const TEMP_DISAGREEMENT_THRESHOLD = 4;

function openMeteoToLiveWeather(r: OpenMeteoConditionResult): LiveWeatherData {
  return {
    temperature: r.temperature ?? 0,
    humidity: r.humidity ?? 0,
    windSpeed: r.windSpeed ?? 0,
    windGusts: r.windGusts,
    weatherCode: r.weatherCode,
    condition: r.condition,
    conditionLabelKey: r.conditionLabelKey,
    timestamp: new Date().toISOString(),
  };
}

/**
 * Fetches current weather data using simplified architecture:
 * 1. WeatherAPI as PRIMARY source (condition, temp, wind, humidity)
 * 2. AEMET optionally ENRICHES with fresh sensor data (temp, humidity only)
 * 3. Without fresh AEMET: sanity check against Open-Meteo — if temperatures differ by
 *    TEMP_DISAGREEMENT_THRESHOLD or more, Open-Meteo's reading replaces WeatherAPI's
 * 4. Open-Meteo as FALLBACK when WeatherAPI unavailable
 * 5. Cache as final fallback
 *
 * Otherwise no cross-validation between sources - trust WeatherAPI for conditions.
 *
 * @param lat Latitude
 * @param lon Longitude
 * @param stationId Station ID for cache key and optional AEMET enrichment
 * @param forceRefresh If true, skip cache fallback on error (for pull-to-refresh)
 * @returns LiveWeatherResult with data and cache status, or null if all fails
 */
export async function fetchLiveWeather(
  lat: number,
  lon: number,
  stationId?: string,
  forceRefresh: boolean = false
): Promise<LiveWeatherResult | null> {
  // Force mock data for UI testing
  if (USE_MOCK_DATA) {
    console.log('[DEV] Using mock weather data');
    return { data: getMockWeatherData(), isFromCache: false };
  }

  // Check in-memory rate limit cache first (15 min TTL)
  if (stationId && !forceRefresh) {
    const rateLimitCached = getFromRateLimitCache(stationId);
    if (rateLimitCached) {
      console.log('[Cache] Using rate-limited data (< 15 min old)');
      return { data: refreshDayNightCondition(rateLimitCached), isFromCache: true };
    }
  }

  // ─── PRIMARY: WeatherAPI ───────────────────────────────────────────────────
  let weatherData: LiveWeatherData | null = null;
  let dataSource = '';
  let hasFreshAemet = false;

  const weatherAPIData = await fetchWeatherAPICondition(lat, lon);

  if (weatherAPIData) {
    dataSource = 'WeatherAPI';
    weatherData = {
      temperature: weatherAPIData.temperature ?? 0,
      humidity: weatherAPIData.humidity ?? 0,
      windSpeed: weatherAPIData.windSpeed ?? 0,
      windGusts: weatherAPIData.windGusts,
      weatherCode: weatherAPIData.weatherCode,
      condition: weatherAPIData.condition,
      conditionLabelKey: weatherAPIData.conditionLabelKey,
      timestamp: new Date().toISOString(),
    };

    // ─── OPTIONAL: AEMET enrichment (fresh sensor data only) ───
    if (stationId && AEMET_API_KEY) {
      const aemetResult = await fetchAemetLiveWeather(stationId);

      if (aemetResult) {
        const observationAge = aemetResult.timestamp
          ? Date.now() - new Date(aemetResult.timestamp).getTime()
          : Infinity;
        const ONE_HOUR_MS = 60 * 60 * 1000;

        if (observationAge < ONE_HOUR_MS) {
          // AEMET data is fresh - use it for temp/humidity (more accurate sensors)
          const ageMinutes = Math.round(observationAge / 60000);
          console.log(`[AEMET] Enriching with fresh sensor data (${ageMinutes}min old): ${aemetResult.data.temperature}°C, ${aemetResult.data.humidity}%`);

          weatherData = {
            ...weatherData,
            temperature: aemetResult.data.temperature,
            humidity: aemetResult.data.humidity,
            // Optionally use AEMET precipitation if available (for UI indicator)
            ...(aemetResult.data.precipitation !== undefined && {
              precipitation: aemetResult.data.precipitation,
            }),
            timestamp: aemetResult.timestamp,
          };
          dataSource = 'WeatherAPI + AEMET';
          hasFreshAemet = true;
        } else {
          const ageHours = Math.round(observationAge / 3600000 * 10) / 10;
          console.log(`[AEMET] Skipping stale sensor data (${ageHours}h old)`);
        }
      }
    }
  }

  // ─── SANITY CHECK: WeatherAPI vs Open-Meteo (no AEMET sensor to anchor) ───
  // WeatherAPI's model can be badly off for a point (e.g. Los Cristianos 04.12.2026:
  // 12°C + "patchy rain" while it was ~18°C and clear). Fresh AEMET readings normally
  // mask that; without them, a large temperature gap means WeatherAPI is unreliable
  // here right now, so use Open-Meteo's whole reading instead.
  if (weatherData && !hasFreshAemet) {
    const openMeteoData = await fetchOpenMeteoCondition(lat, lon);

    if (
      openMeteoData?.temperature !== undefined &&
      Math.abs(openMeteoData.temperature - weatherData.temperature) >= TEMP_DISAGREEMENT_THRESHOLD
    ) {
      console.warn(`[Live] WeatherAPI ${weatherData.temperature}°C vs Open-Meteo ${openMeteoData.temperature}°C — using Open-Meteo`);
      dataSource = 'Open-Meteo (WeatherAPI disagreed)';
      weatherData = openMeteoToLiveWeather(openMeteoData);
    }
  }

  // ─── FALLBACK: Open-Meteo ──────────────────────────────────────────────────
  if (!weatherData) {
    console.log('[WeatherAPI] Failed, trying Open-Meteo...');
    const openMeteoData = await fetchOpenMeteoCondition(lat, lon);

    if (openMeteoData) {
      dataSource = 'Open-Meteo';
      weatherData = openMeteoToLiveWeather(openMeteoData);
    }
  }

  // ─── FALLBACK: Cache ───────────────────────────────────────────────────────
  if (!weatherData && stationId && !forceRefresh) {
    const cached = await getWeatherFromCache(stationId);
    if (cached) {
      console.log('[Cache] Using cached weather data (all APIs failed)');
      return { data: refreshDayNightCondition(cached), isFromCache: true };
    }
  }

  // ─── FALLBACK: Mock data (DEV only) ────────────────────────────────────────
  if (!weatherData) {
    if (__DEV__) {
      console.log('[DEV] All sources failed, using mock data');
      return { data: getMockWeatherData(), isFromCache: false };
    }
    return null;
  }

  // ─── SUCCESS: Save to cache and return ─────────────────────────────────────
  console.log(`[Live] Data source: ${dataSource}`);

  if (stationId) {
    await saveWeatherToCache(stationId, weatherData);
    saveToRateLimitCache(stationId, weatherData);
  }

  return { data: weatherData, isFromCache: false };
}

// ─── MULTI-STATION WEATHER VALIDATION (Tuineje Problem Fix) ──────────────────

/**
 * Result of multi-station weather validation
 * Used to detect when nearby stations report significantly different conditions
 */
export interface WeatherValidationResult {
  /** Primary station weather data */
  primaryData: LiveWeatherData;
  /** Whether there's a significant weather discrepancy between stations */
  hasDiscrepancy: boolean;
  /** Warning message if discrepancy detected */
  discrepancyWarning?: string;
  /** Alternative station data if discrepancy detected and it shows worse weather */
  alternativeData?: {
    stationName: string;
    stationId: string;
    distance: number;
    data: LiveWeatherData;
  };
}

// Thresholds for detecting weather discrepancies
const WIND_DISCREPANCY_THRESHOLD = 15; // km/h difference
const GUSTS_DISCREPANCY_THRESHOLD = 20; // km/h difference

/**
 * Validates weather by comparing data from 2 nearest stations
 * If the second station shows significantly different (worse) conditions,
 * returns a warning and the alternative data
 *
 * This addresses the "Tuineje problem" where coastal stations may show
 * calm conditions while inland areas experience storms
 *
 * @param lat User latitude
 * @param lon User longitude
 * @param primaryResult Primary weather data already fetched
 * @returns Validation result with potential discrepancy warning
 */
export async function validateWeatherWithNearbyStation(
  lat: number,
  lon: number,
  primaryResult: LiveWeatherResult,
  primaryStationId: string
): Promise<WeatherValidationResult> {
  const result: WeatherValidationResult = {
    primaryData: primaryResult.data,
    hasDiscrepancy: false,
  };

  // Find 2 nearest stations (excluding high altitude)
  const nearestStations = findNearestStations(lat, lon, 2, true);

  // If we don't have a second station nearby, skip validation
  if (nearestStations.length < 2) {
    return result;
  }

  // Get the second nearest station (the first should be the primary)
  const alternativeStation = nearestStations.find(s => s.stationId !== primaryStationId);
  if (!alternativeStation) {
    return result;
  }

  // Only compare if alternative station is within reasonable distance (100km)
  if (alternativeStation.distance > 100) {
    return result;
  }

  // Check cache for alternative station first to avoid unnecessary API calls
  const cachedAltData = getFromRateLimitCache(alternativeStation.stationId);
  let altWeather: { data: LiveWeatherData; timestamp: string } | null;

  if (cachedAltData) {
    console.log(`[WeatherValidation] Using cached data for ${alternativeStation.name}`);
    altWeather = { data: cachedAltData, timestamp: new Date().toISOString() };
  } else {
    // Fetch fresh data from alternative station
    altWeather = await fetchAemetLiveWeather(alternativeStation.stationId);
    // Save to cache if successful
    if (altWeather) {
      saveToRateLimitCache(alternativeStation.stationId, altWeather.data);
    }
  }

  if (!altWeather) {
    return result;
  }

  const primary = primaryResult.data;
  const alt = altWeather.data;

  // Check for precipitation discrepancy
  // If alternative station has precipitation but primary doesn't
  const primaryHasPrecip = (primary.precipitation ?? 0) > 0;
  const altHasPrecip = (alt.precipitation ?? 0) > 0;

  if (altHasPrecip && !primaryHasPrecip) {
    result.hasDiscrepancy = true;
    result.discrepancyWarning = `weather_discrepancy_rain`;
    result.alternativeData = {
      stationName: alternativeStation.name,
      stationId: alternativeStation.stationId,
      distance: alternativeStation.distance,
      data: alt,
    };
    console.log(`[WeatherValidation] Discrepancy: ${alternativeStation.name} has rain, primary doesn't`);
    return result;
  }

  // Check for wind gust discrepancy
  const primaryGusts = primary.windGusts ?? 0;
  const altGusts = alt.windGusts ?? 0;

  if (altGusts > primaryGusts + GUSTS_DISCREPANCY_THRESHOLD && altGusts > GUSTS_WINDY_THRESHOLD) {
    result.hasDiscrepancy = true;
    result.discrepancyWarning = `weather_discrepancy_wind`;
    result.alternativeData = {
      stationName: alternativeStation.name,
      stationId: alternativeStation.stationId,
      distance: alternativeStation.distance,
      data: alt,
    };
    console.log(`[WeatherValidation] Discrepancy: ${alternativeStation.name} has stronger gusts (${altGusts} vs ${primaryGusts} km/h)`);
    return result;
  }

  // Check for wind speed discrepancy
  if (alt.windSpeed > primary.windSpeed + WIND_DISCREPANCY_THRESHOLD) {
    result.hasDiscrepancy = true;
    result.discrepancyWarning = `weather_discrepancy_wind`;
    result.alternativeData = {
      stationName: alternativeStation.name,
      stationId: alternativeStation.stationId,
      distance: alternativeStation.distance,
      data: alt,
    };
    console.log(`[WeatherValidation] Discrepancy: ${alternativeStation.name} has stronger winds (${alt.windSpeed} vs ${primary.windSpeed} km/h)`);
  }

  return result;
}

// ─── CALIMA DETECTION (WAQI + Open-Meteo Air Quality API) ─────────────────────

// PM10 thresholds for Calima detection (µg/m³)
// WAQI uses real station measurements, so thresholds are accurate
const PM10_CALIMA_THRESHOLD = 50; // Elevated dust levels
const PM10_SEVERE_CALIMA_THRESHOLD = 100; // Severe Calima conditions

export interface CalimaStatus {
  isDetected: boolean;
  isSevere: boolean;
  pm10: number;
  timestamp: string;
  source: 'waqi' | 'open-meteo';
}

interface WAQIResponse {
  status: string;
  data: {
    aqi: number;
    time: {
      s: string; // Local time string, e.g., "2024-03-12 09:00:00"
      iso: string; // ISO timestamp
    };
    iaqi: {
      pm10?: { v: number };
      pm25?: { v: number };
    };
    city: {
      name: string;
      geo: [number, number];
    };
  };
}

interface OpenMeteoAirQualityResponse {
  current: {
    time: string;
    pm10: number;
  };
}

/**
 * Fetches Calima status from WAQI (World Air Quality Index) API
 * Uses real station measurements from 49 stations in Canary Islands
 * @param lat Latitude
 * @param lon Longitude
 * @returns CalimaStatus or null if request fails
 */
async function fetchCalimaFromWAQI(
  lat: number,
  lon: number
): Promise<CalimaStatus | null> {
  if (!WAQI_TOKEN) {
    console.warn('[WAQI] No API token configured');
    return null;
  }

  const TIMEOUT_MS = 10000;

  try {
    const url = `https://api.waqi.info/feed/geo:${lat};${lon}/?token=${WAQI_TOKEN}`;

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), TIMEOUT_MS);

    const response = await fetch(url, {
      method: 'GET',
      headers: {
        'Accept': 'application/json',
      },
      signal: controller.signal,
    });

    clearTimeout(timeoutId);

    if (!response.ok) {
      console.warn(`[WAQI] API error: ${response.status}`);
      return null;
    }

    const data: WAQIResponse = await response.json();

    if (data.status !== 'ok' || !data.data) {
      console.warn('[WAQI] Invalid response status:', data.status);
      return null;
    }

    // WAQI returns PM10 in iaqi.pm10.v (individual AQI value, not concentration)
    // For Calima detection, we need the actual concentration
    // WAQI AQI to concentration conversion for PM10:
    // AQI 0-50 = 0-54 µg/m³, AQI 51-100 = 55-154 µg/m³, etc.
    const pm10Aqi = data.data.iaqi.pm10?.v;

    if (pm10Aqi === undefined) {
      // If PM10 not available from WAQI, don't use overall AQI as fallback
      // Overall AQI can be elevated due to other pollutants (ozone, NO2, SO2)
      // that are NOT related to Calima. Let Open-Meteo handle it instead.
      console.log(`[WAQI] No PM10 data available, falling back to Open-Meteo`);
      return null;
    }

    // Convert PM10 AQI back to concentration (approximate)
    // US EPA PM10 AQI breakpoints: https://www.airnow.gov/aqi/aqi-basics/
    const pm10Concentration = convertPM10AqiToConcentration(pm10Aqi);

    console.log(`[WAQI] PM10 AQI: ${pm10Aqi}, estimated concentration: ${pm10Concentration} µg/m³`);

    return {
      isDetected: pm10Concentration >= PM10_CALIMA_THRESHOLD,
      isSevere: pm10Concentration >= PM10_SEVERE_CALIMA_THRESHOLD,
      pm10: Math.round(pm10Concentration),
      timestamp: data.data.time.iso || data.data.time.s,
      source: 'waqi',
    };
  } catch (error) {
    if (error instanceof Error) {
      if (error.name === 'AbortError') {
        console.warn('[WAQI] Request timed out');
      } else {
        console.warn('[WAQI] Network error -', error.message);
      }
    }
    return null;
  }
}

/**
 * Converts PM10 AQI value back to approximate concentration (µg/m³)
 * Based on US EPA AQI breakpoints for PM10
 * https://www.airnow.gov/aqi/aqi-basics/
 */
function convertPM10AqiToConcentration(aqi: number): number {
  // AQI breakpoints for PM10 (24-hour average):
  // AQI 0-50 = 0-54 µg/m³
  // AQI 51-100 = 55-154 µg/m³
  // AQI 101-150 = 155-254 µg/m³
  // AQI 151-200 = 255-354 µg/m³
  // AQI 201-300 = 355-424 µg/m³
  // AQI 301-500 = 425-604 µg/m³

  if (aqi <= 50) {
    return (aqi / 50) * 54;
  } else if (aqi <= 100) {
    return 55 + ((aqi - 51) / 49) * 99;
  } else if (aqi <= 150) {
    return 155 + ((aqi - 101) / 49) * 99;
  } else if (aqi <= 200) {
    return 255 + ((aqi - 151) / 49) * 99;
  } else if (aqi <= 300) {
    return 355 + ((aqi - 201) / 99) * 69;
  } else {
    return 425 + ((aqi - 301) / 199) * 179;
  }
}

/**
 * Fetches Calima status from Open-Meteo Air Quality API (fallback)
 * Uses model-based predictions, less accurate during Calima episodes
 * @param lat Latitude
 * @param lon Longitude
 * @returns CalimaStatus or null if request fails
 */
async function fetchCalimaFromOpenMeteo(
  lat: number,
  lon: number
): Promise<CalimaStatus | null> {
  const TIMEOUT_MS = 10000;

  try {
    const url = `https://air-quality-api.open-meteo.com/v1/air-quality?latitude=${lat}&longitude=${lon}&current=pm10&timezone=auto`;

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), TIMEOUT_MS);

    const response = await fetch(url, {
      method: 'GET',
      headers: {
        'Accept': 'application/json',
      },
      signal: controller.signal,
    });

    clearTimeout(timeoutId);

    if (!response.ok) {
      console.warn(`[Open-Meteo AQ] API error: ${response.status}`);
      return null;
    }

    const data: OpenMeteoAirQualityResponse = await response.json();

    if (!data.current || data.current.pm10 === undefined) {
      console.warn('[Open-Meteo AQ] No PM10 data available');
      return null;
    }

    const pm10 = data.current.pm10;

    return {
      isDetected: pm10 >= PM10_CALIMA_THRESHOLD,
      isSevere: pm10 >= PM10_SEVERE_CALIMA_THRESHOLD,
      pm10: Math.round(pm10),
      timestamp: data.current.time,
      source: 'open-meteo',
    };
  } catch (error) {
    if (error instanceof Error) {
      if (error.name === 'AbortError') {
        console.warn('[Open-Meteo AQ] Request timed out');
      } else {
        console.warn('[Open-Meteo AQ] Network error -', error.message);
      }
    }
    return null;
  }
}

/**
 * Fetches current air quality data to detect Calima (Saharan dust storm).
 * Queries WAQI (real station measurements) and Open-Meteo (model-based) in parallel.
 * Prefers WAQI when both are available — Open-Meteo can lag 6-24h after Calima ends,
 * causing false alarms. Falls back to Open-Meteo only when WAQI is unavailable.
 * @param lat Latitude
 * @param lon Longitude
 * @returns CalimaStatus or null if all sources fail
 */
export async function fetchCalimaStatus(
  lat: number,
  lon: number
): Promise<CalimaStatus | null> {
  // Fetch from both sources in parallel for better performance
  const [waqiResult, openMeteoResult] = await Promise.all([
    fetchCalimaFromWAQI(lat, lon),
    fetchCalimaFromOpenMeteo(lat, lon),
  ]);

  // If both sources failed, return null
  if (!waqiResult && !openMeteoResult) {
    console.log('[Calima] Both sources unavailable');
    return null;
  }

  // If only one source available, use it
  if (!waqiResult) {
    console.log('[Calima] Using Open-Meteo (WAQI unavailable)');
    return openMeteoResult;
  }
  if (!openMeteoResult) {
    console.log('[Calima] Using WAQI (Open-Meteo unavailable)');
    return waqiResult;
  }

  // Both sources available - prefer WAQI (real sensor, updates hourly) over Open-Meteo (model, lags 6-24h after Calima ends)
  // Open-Meteo can show elevated PM10 for up to 24h after actual Calima clears, causing false alarms
  console.log(`[Calima] Using WAQI (PM10: ${waqiResult.pm10}) over Open-Meteo (PM10: ${openMeteoResult.pm10})`);
  return waqiResult;
}

// ─── COASTAL ALERTS (AEMET Meteoalerta API) ────────────────────────────────────

import { CoastalAlert, AlertSeverity, AlertPhenomenon } from '../types';

// AEMET Meteoalerta geocodes for Canary Islands (used to filter alerts)
// API only accepts region code "65" for Canarias, then we filter by these geocodes
// See: https://www.aemet.es/en/eltiempo/prediccion/avisos
const AEMET_ISLAND_GEOCODES: Record<string, string[]> = {
  'Lanzarote': ['659101', '659101C'],
  'Fuerteventura': ['659201', '659201C'],
  'Gran Canaria': ['659001', '659001C', '659003', '659003C', '659004', '659004C'],
  'Tenerife': ['659601', '659601C', '659602', '659602C', '659603', '659603C'],
  'La Palma': ['659302', '659302C', '659303', '659303C', '659304', '659304C'],
  'La Gomera': ['659401', '659401C'],
  'El Hierro': ['659501', '659501C'],
};

// Island center latitudes for determining north/south coast
// Used to filter coastal alerts by zone (e.g., "Costa - Norte" vs "Costa - Sur")
const ISLAND_CENTER_LATITUDES: Record<string, number> = {
  'Gran Canaria': 27.95,   // North: Las Palmas ~28.1, South: Maspalomas ~27.76
  'Tenerife': 28.30,       // North: Puerto de la Cruz ~28.4, South: Los Cristianos ~28.05
  'Fuerteventura': 28.40,  // North: Corralejo ~28.73, South: Morro Jable ~28.05
  'Lanzarote': 29.00,      // Relatively small, less relevant
  'La Palma': 28.68,       // East/West more relevant than N/S
  'La Gomera': 28.10,      // Small island
  'El Hierro': 27.75,      // Small island
};

/**
 * Determines if a coastal alert matches the user's location based on coast zone.
 * AEMET issues separate alerts for "Costa - Norte" and "Costa - Sur" zones.
 * This function filters out alerts that don't apply to the user's coast.
 */
function doesCoastalAlertMatchLocation(areaDesc: string, lat: number | undefined, island: string): boolean {
  // If no latitude provided, show all alerts for the island (backwards compatibility)
  if (lat === undefined) return true;

  const centerLat = ISLAND_CENTER_LATITUDES[island];
  // If we don't have center data for this island, show all alerts
  if (!centerLat) return true;

  const areaLower = areaDesc.toLowerCase();
  const isNorthAlert = areaLower.includes('norte') || areaLower.includes('north');
  const isSouthAlert = areaLower.includes('sur') || areaLower.includes('south');

  // If alert doesn't specify north/south, it applies to the whole island
  if (!isNorthAlert && !isSouthAlert) return true;

  const isUserInNorth = lat > centerLat;

  // Match alert zone to user location
  if (isNorthAlert && isUserInNorth) return true;
  if (isSouthAlert && !isUserInNorth) return true;

  return false;
}

// Note: Uses AEMET_API_KEY already defined above in this file

/** Maps AEMET nivel to AlertSeverity */
function mapAemetSeverity(nivel: string): AlertSeverity {
  switch (nivel?.toLowerCase()) {
    case 'rojo':
    case 'red':
      return 'red';
    case 'naranja':
    case 'orange':
      return 'orange';
    case 'amarillo':
    case 'yellow':
    default:
      return 'yellow';
  }
}

/** Maps AEMET event type to AlertPhenomenon */
function mapAemetPhenomenon(eventType: string): AlertPhenomenon {
  const type = eventType?.toLowerCase() || '';
  if (type.includes('costero') || type.includes('coastal') || type.includes('olas') || type.includes('wave')) {
    return 'coastal';
  }
  if (type.includes('viento') || type.includes('wind')) {
    return 'wind';
  }
  if (type.includes('lluvia') || type.includes('rain') || type.includes('precipit')) {
    return 'rain';
  }
  if (type.includes('tormenta') || type.includes('storm') || type.includes('thunder')) {
    return 'thunderstorm';
  }
  if (type.includes('temperat') || type.includes('calor') || type.includes('frio')) {
    return 'temperature';
  }
  if (type.includes('nieve') || type.includes('nevad') || type.includes('snow')) {
    return 'snow';
  }
  return 'other';
}

/** Parsed alert from CAP XML embedded in TAR archive */
interface ParsedCapAlert {
  id: string;
  nivel: string;
  fenomeno: string;
  descripcion: string;
  inicio: string;
  fin: string;
  areaDesc: string;
  geocode: string;
}

/**
 * Parses CAP XML alerts from AEMET TAR archive response
 * AEMET returns alerts as a TAR archive containing XML files in CAP 1.2 format
 */
function parseCapAlertsFromTar(tarContent: string): ParsedCapAlert[] {
  const alerts: ParsedCapAlert[] = [];

  // Split by XML declaration to find individual alert files
  const xmlParts = tarContent.split('<?xml version="1.0"');

  for (const part of xmlParts) {
    if (!part.includes('<alert')) continue;

    const xml = '<?xml version="1.0"' + part;

    // Extract Spanish language info block (language>es-ES)
    const spanishInfoMatch = xml.match(/<info>\s*<language>es-ES<\/language>([\s\S]*?)<\/info>/);
    if (!spanishInfoMatch) continue;

    const infoBlock = spanishInfoMatch[1];

    // Extract identifier
    const idMatch = xml.match(/<identifier>([^<]+)<\/identifier>/);
    const id = idMatch?.[1] || `aemet-${Date.now()}-${Math.random()}`;

    // Extract event type (fenomeno)
    const eventMatch = infoBlock.match(/<event>([^<]+)<\/event>/);
    const fenomeno = eventMatch?.[1] || '';

    // Extract nivel (severity level)
    const nivelMatch = infoBlock.match(/<valueName>AEMET-Meteoalerta nivel<\/valueName>\s*<value>([^<]+)<\/value>/);
    const nivel = nivelMatch?.[1] || 'amarillo';

    // Extract description
    const descMatch = infoBlock.match(/<description>([^<]+)<\/description>/);
    const descripcion = descMatch?.[1] || '';

    // Extract onset (start time)
    const onsetMatch = infoBlock.match(/<onset>([^<]+)<\/onset>/);
    const inicio = onsetMatch?.[1] || '';

    // Extract expires (end time)
    const expiresMatch = infoBlock.match(/<expires>([^<]+)<\/expires>/);
    const fin = expiresMatch?.[1] || '';

    // Extract area info
    const areaMatch = infoBlock.match(/<area>([\s\S]*?)<\/area>/);
    if (!areaMatch) continue;

    const areaBlock = areaMatch[1];

    // Extract areaDesc
    const areaDescMatch = areaBlock.match(/<areaDesc>([^<]+)<\/areaDesc>/);
    const areaDesc = areaDescMatch?.[1] || '';

    // Extract geocode
    const geocodeMatch = areaBlock.match(/<valueName>AEMET-Meteoalerta zona<\/valueName>\s*<value>([^<]+)<\/value>/);
    const geocode = geocodeMatch?.[1] || '';

    if (fenomeno && fin) {
      alerts.push({
        id,
        nivel,
        fenomeno,
        descripcion,
        inicio,
        fin,
        areaDesc,
        geocode,
      });
      // Debug: Log parsed wind alerts
      if (fenomeno.toLowerCase().includes('viento')) {
        console.log(`[Alerts] Parsed wind alert: geocode="${geocode}", fenomeno="${fenomeno}", nivel="${nivel}", area="${areaDesc}"`);
      }
    }
  }

  return alerts;
}

// ─── SHARED ALERTS CACHE ─────────────────────────────────────────────────────
// Cache for all parsed alerts to avoid multiple API calls (rate limit: 429)

interface AlertsCache {
  alerts: ParsedCapAlert[];
  timestamp: number;
}

let alertsCache: AlertsCache | null = null;
const ALERTS_CACHE_TTL = 5 * 60 * 1000; // 5 minutes cache

/**
 * Fetches and caches all alerts from AEMET Meteoalerta API
 * Uses a 5-minute cache to avoid rate limiting (HTTP 429)
 */
async function fetchAllAlertsWithCache(): Promise<ParsedCapAlert[] | null> {
  // Check cache
  if (alertsCache && Date.now() - alertsCache.timestamp < ALERTS_CACHE_TTL) {
    console.log(`[Alerts] Using cached data (${alertsCache.alerts.length} alerts)`);
    return alertsCache.alerts;
  }

  if (!AEMET_API_KEY) {
    console.warn('[Alerts] No API key configured');
    return null;
  }

  try {
    console.log('[Alerts] Fetching fresh data from AEMET...');

    // Step 1: Get data URL from AEMET API
    const endpoint = 'https://opendata.aemet.es/opendata/api/avisos_cap/ultimoelaborado/area/65';
    const controller1 = new AbortController();
    const timeoutId1 = setTimeout(() => controller1.abort(), 15000);

    const metaResponse = await fetch(endpoint, {
      method: 'GET',
      headers: {
        'api_key': AEMET_API_KEY,
        'Accept': 'application/json',
      },
      signal: controller1.signal,
    });

    clearTimeout(timeoutId1);

    if (!metaResponse.ok) {
      console.warn(`[Alerts] Meta request failed: ${metaResponse.status}`);
      return alertsCache?.alerts || null; // Return stale cache if available
    }

    const metaData = await metaResponse.json();

    if (metaData.estado !== 200 || !metaData.datos) {
      console.warn(`[Alerts] API returned estado: ${metaData.estado}, datos: ${metaData.datos ? 'present' : 'missing'}`);
      console.warn(`[Alerts] Full response: ${JSON.stringify(metaData).substring(0, 500)}`);
      return alertsCache?.alerts || null;
    }

    // Step 2: Fetch TAR archive from datos URL
    console.log(`[Alerts] Fetching TAR from: ${metaData.datos}`);
    const controller2 = new AbortController();
    const timeoutId2 = setTimeout(() => controller2.abort(), 15000);

    const dataResponse = await fetch(metaData.datos, {
      method: 'GET',
      signal: controller2.signal,
    });

    clearTimeout(timeoutId2);

    if (!dataResponse.ok) {
      console.warn(`[Alerts] Data request failed: ${dataResponse.status}`);
      return alertsCache?.alerts || null;
    }

    // Log response headers to debug content type
    const contentType = dataResponse.headers.get('content-type');
    const contentLength = dataResponse.headers.get('content-length');
    console.log(`[Alerts] Response headers: content-type="${contentType}", content-length="${contentLength}"`);

    // Get response - try arrayBuffer first to handle binary TAR properly
    const arrayBuffer = await dataResponse.arrayBuffer();
    console.log(`[Alerts] Received response: ${arrayBuffer.byteLength} bytes`);

    // Convert to string for parsing
    const tarContent = new TextDecoder('utf-8').decode(arrayBuffer);
    console.log(`[Alerts] Decoded TAR content: ${tarContent.length} chars`);

    // Debug: Show content if small (likely error or empty) or first 500 chars
    if (tarContent.length < 500) {
      console.log(`[Alerts] TAR content preview: "${tarContent.substring(0, 500)}"`);
    } else {
      // Show start and check if it contains XML
      const hasXml = tarContent.includes('<?xml');
      const xmlCount = (tarContent.match(/<alert/g) || []).length;
      console.log(`[Alerts] TAR contains XML: ${hasXml}, alert tags found: ${xmlCount}`);
    }

    // Parse CAP alerts from TAR content
    const parsedAlerts = parseCapAlertsFromTar(tarContent);
    console.log(`[Alerts] Parsed ${parsedAlerts.length} total alerts from TAR, caching...`);

    // Update cache
    alertsCache = {
      alerts: parsedAlerts,
      timestamp: Date.now(),
    };

    return parsedAlerts;
  } catch (error) {
    if (error instanceof Error) {
      if (error.name === 'AbortError') {
        console.warn('[Alerts] Request timed out');
      } else {
        console.warn('[Alerts] Error:', error.message);
      }
    }
    return alertsCache?.alerts || null;
  }
}

/**
 * Fetches coastal weather alerts from AEMET Meteoalerta API
 * Uses shared cache to avoid rate limiting
 *
 * @param island Island name to filter alerts
 * @param lat Optional latitude to filter by coast zone (north/south)
 * @returns Array of CoastalAlert or null if request fails
 */
export async function fetchCoastalAlerts(
  island: string,
  lat?: number
): Promise<CoastalAlert[] | null> {
  const islandGeocodes = AEMET_ISLAND_GEOCODES[island];
  if (!islandGeocodes) {
    console.warn(`[CoastalAlerts] Unknown island: ${island}`);
    return null;
  }

  const allAlerts = await fetchAllAlertsWithCache();
  if (!allAlerts) return null;

  const now = new Date();
  const coastalAlerts = allAlerts
    .filter((alert) => {
      // Use startsWith for geocode matching - AEMET may return codes with different suffixes
      const alertGeocode = alert.geocode?.trim() || '';
      const matchesIsland = islandGeocodes.some(code =>
        alertGeocode === code ||
        alertGeocode.startsWith(code.replace('C', '')) ||
        code.startsWith(alertGeocode)
      );
      if (!matchesIsland) return false;

      const phenomenon = mapAemetPhenomenon(alert.fenomeno);
      if (phenomenon !== 'coastal') return false;

      const endTime = new Date(alert.fin);
      if (endTime <= now) return false;

      // Filter by coast zone (north/south) based on user latitude
      if (!doesCoastalAlertMatchLocation(alert.areaDesc, lat, island)) {
        console.log(`[CoastalAlerts] Skipping alert for wrong coast: "${alert.areaDesc}" (user lat: ${lat})`);
        return false;
      }

      return true;
    })
    .map((alert): CoastalAlert => ({
      id: alert.id,
      severity: mapAemetSeverity(alert.nivel),
      phenomenon: 'coastal',
      headline: alert.fenomeno || 'Fenómenos Costeros',
      description: alert.descripcion || '',
      startTime: alert.inicio,
      endTime: alert.fin,
      areaName: alert.areaDesc || island,
      eventCode: alert.fenomeno,
    }));

  const severityOrder: Record<AlertSeverity, number> = { red: 3, orange: 2, yellow: 1 };
  coastalAlerts.sort((a, b) => severityOrder[b.severity] - severityOrder[a.severity]);

  console.log(`[CoastalAlerts] Found ${coastalAlerts.length} alerts for ${island} (lat: ${lat ?? 'not provided'})`);
  return coastalAlerts;
}

/**
 * Returns the most severe coastal alert for a location
 * Use this to display a single alert card in the UI
 *
 * @param island Island name to filter alerts
 * @param lat Optional latitude to filter by coast zone (north/south)
 */
export async function fetchMostSevereCoastalAlert(
  island: string,
  lat?: number
): Promise<CoastalAlert | null> {
  const alerts = await fetchCoastalAlerts(island, lat);
  if (!alerts || alerts.length === 0) return null;
  return alerts[0]; // Already sorted by severity
}

/**
 * Fetches wind weather alerts from AEMET Meteoalerta API
 * Uses shared cache to avoid rate limiting
 *
 * @param island Island name to filter alerts
 * @returns Array of wind alerts or null if request fails
 */
export async function fetchWindAlerts(
  island: string
): Promise<CoastalAlert[] | null> {
  const islandGeocodes = AEMET_ISLAND_GEOCODES[island];
  if (!islandGeocodes) {
    console.warn(`[WindAlerts] Unknown island: ${island}`);
    return null;
  }

  const allAlerts = await fetchAllAlertsWithCache();
  if (!allAlerts) return null;

  // Debug: Log all alerts with wind-related keywords
  console.log(`[WindAlerts] Checking ${allAlerts.length} total alerts for ${island}`);
  console.log(`[WindAlerts] Expected geocodes: ${islandGeocodes.join(', ')}`);

  // Debug: Show all wind-related alerts
  const windRelatedAlerts = allAlerts.filter(a =>
    a.fenomeno?.toLowerCase().includes('viento') ||
    a.fenomeno?.toLowerCase().includes('wind')
  );
  console.log(`[WindAlerts] Wind-related alerts found: ${windRelatedAlerts.length}`);
  windRelatedAlerts.forEach(a => {
    console.log(`[WindAlerts] - geocode: "${a.geocode}", fenomeno: "${a.fenomeno}", nivel: "${a.nivel}", fin: "${a.fin}"`);
  });

  const now = new Date();
  const windAlerts = allAlerts
    .filter((alert) => {
      // Use startsWith for geocode matching - AEMET may return codes with different suffixes
      const alertGeocode = alert.geocode?.trim() || '';
      const matchesIsland = islandGeocodes.some(code =>
        alertGeocode === code ||
        alertGeocode.startsWith(code.replace('C', '')) ||
        code.startsWith(alertGeocode)
      );
      const phenomenon = mapAemetPhenomenon(alert.fenomeno);
      const isWind = phenomenon === 'wind';
      const isGreen = alert.nivel?.toLowerCase() === 'verde' || alert.nivel?.toLowerCase() === 'green';
      const endTime = new Date(alert.fin);
      const notExpired = endTime > now;

      // Debug: Log why alerts are filtered out
      if (isWind) {
        console.log(`[WindAlerts] Evaluating: geocode="${alert.geocode}", matchesIsland=${matchesIsland}, isGreen=${isGreen}, notExpired=${notExpired}`);
      }

      if (!matchesIsland) return false;
      if (!isWind) return false;
      if (isGreen) return false;
      return notExpired;
    })
    .map((alert): CoastalAlert => ({
      id: alert.id,
      severity: mapAemetSeverity(alert.nivel),
      phenomenon: 'wind',
      headline: alert.fenomeno || 'Vientos',
      description: alert.descripcion || '',
      startTime: alert.inicio,
      endTime: alert.fin,
      areaName: alert.areaDesc || island,
      eventCode: alert.fenomeno,
    }));

  const severityOrder: Record<AlertSeverity, number> = { red: 3, orange: 2, yellow: 1 };
  windAlerts.sort((a, b) => severityOrder[b.severity] - severityOrder[a.severity]);

  console.log(`[WindAlerts] Found ${windAlerts.length} alerts for ${island}`);
  return windAlerts;
}

/**
 * Returns the most severe wind alert for a location
 * Use this to display a single alert card in the UI
 */
export async function fetchMostSevereWindAlert(
  island: string
): Promise<CoastalAlert | null> {
  const alerts = await fetchWindAlerts(island);
  if (!alerts || alerts.length === 0) return null;
  return alerts[0]; // Already sorted by severity
}

/**
 * Fetches snow weather alerts from AEMET Meteoalerta API
 * Uses shared cache to avoid rate limiting
 *
 * @param island Island name to filter alerts
 * @returns Array of snow alerts or null if request fails
 */
export async function fetchSnowAlerts(
  island: string
): Promise<CoastalAlert[] | null> {
  const islandGeocodes = AEMET_ISLAND_GEOCODES[island];
  if (!islandGeocodes) {
    console.warn(`[SnowAlerts] Unknown island: ${island}`);
    return null;
  }

  const allAlerts = await fetchAllAlertsWithCache();
  if (!allAlerts) return null;

  const now = new Date();
  const snowAlerts = allAlerts
    .filter((alert) => {
      // Use startsWith for geocode matching - AEMET may return codes with different suffixes
      const alertGeocode = alert.geocode?.trim() || '';
      const matchesIsland = islandGeocodes.some(code =>
        alertGeocode === code ||
        alertGeocode.startsWith(code.replace('C', '')) ||
        code.startsWith(alertGeocode)
      );
      if (!matchesIsland) return false;

      const phenomenon = mapAemetPhenomenon(alert.fenomeno);
      if (phenomenon !== 'snow') return false;

      // Skip green/verde alerts
      if (alert.nivel?.toLowerCase() === 'verde' || alert.nivel?.toLowerCase() === 'green') return false;

      const endTime = new Date(alert.fin);
      return endTime > now;
    })
    .map((alert): CoastalAlert => ({
      id: alert.id,
      severity: mapAemetSeverity(alert.nivel),
      phenomenon: 'snow',
      headline: alert.fenomeno || 'Nevadas',
      description: alert.descripcion || '',
      startTime: alert.inicio,
      endTime: alert.fin,
      areaName: alert.areaDesc || island,
      eventCode: alert.fenomeno,
    }));

  const severityOrder: Record<AlertSeverity, number> = { red: 3, orange: 2, yellow: 1 };
  snowAlerts.sort((a, b) => severityOrder[b.severity] - severityOrder[a.severity]);

  console.log(`[SnowAlerts] Found ${snowAlerts.length} alerts for ${island}`);
  return snowAlerts;
}

/**
 * Returns the most severe snow alert for a location
 * Use this to display a single alert card in the UI (relevant for high altitude like Teide)
 */
export async function fetchMostSevereSnowAlert(
  island: string
): Promise<CoastalAlert | null> {
  const alerts = await fetchSnowAlerts(island);
  if (!alerts || alerts.length === 0) return null;
  return alerts[0]; // Already sorted by severity
}

// ─── SUN FORECAST (Google Weather API → Open-Meteo, 10 days) ─────────────────────────

const GOOGLE_WEATHER_API_KEY = process.env.EXPO_PUBLIC_GOOGLE_WEATHER_API_KEY || '';
const SUN_FORECAST_CACHE_PREFIX = 'sun_forecast_v2_';
const SUN_FORECAST_CACHE_MS = 3 * 60 * 60 * 1000; // 3h — saves the free monthly quota

export interface SunForecastDay {
  date: string; // YYYY-MM-DD (local date at the location)
  sunChance: number; // 0-100
  condition: WeatherCondition;
  tempMax: number;
  tempMin: number;
  sunshineHours: number | null; // null when the source doesn't provide it (Google)
  daylightHours: number | null;
  precipProbability: number; // %
  precipMm: number | null;
  windMax: number | null; // km/h
  windGusts: number | null; // km/h
  uvIndex: number | null;
  sunrise: string | null; // HH:MM local time
  sunset: string | null; // HH:MM local time
}

interface GoogleForecastDay {
  displayDate: { year: number; month: number; day: number };
  daytimeForecast?: {
    cloudCover?: number;
    uvIndex?: number;
    precipitation?: { probability?: { percent?: number }; qpf?: { quantity?: number } };
    wind?: { speed?: { value?: number }; gust?: { value?: number } };
  };
  maxTemperature?: { degrees: number };
  minTemperature?: { degrees: number };
  sunEvents?: { sunriseTime?: string; sunsetTime?: string };
}

/**
 * Converts a daytime forecast into a sun chance on the same 0-100 scale as
 * calculateSunChance: share of clear sky, reduced by the chance of rain.
 */
function forecastToSunChance(cloudCover: number, precipPercent: number): number {
  return Math.round((100 - cloudCover) * (1 - precipPercent / 100));
}

function sunChanceToCondition(sunChance: number, precipPercent: number): WeatherCondition {
  if (precipPercent >= 50) return 'rainy';
  if (sunChance >= 70) return 'sunny';
  if (sunChance >= 40) return 'partly-sunny';
  return 'cloudy';
}

const roundOrNull = (v: number | null | undefined, digits: number = 0): number | null => {
  if (v === null || v === undefined) return null;
  const f = Math.pow(10, digits);
  return Math.round(v * f) / f;
};

/** Formats an RFC 3339 UTC timestamp as HH:MM in the given IANA time zone. */
function formatTimeInZone(iso: string | undefined, timeZone: string | undefined): string | null {
  if (!iso) return null;
  try {
    return new Date(iso).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', hour12: false, timeZone });
  } catch {
    return null;
  }
}

async function fetchWithTimeout(url: string, timeoutMs: number = 8000): Promise<Response> {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { signal: controller.signal });
  } finally {
    clearTimeout(timeoutId);
  }
}

/** Primary source: Google Maps Weather API (daytime forecast). */
async function fetchGoogleSunForecast(lat: number, lon: number): Promise<SunForecastDay[] | null> {
  if (!GOOGLE_WEATHER_API_KEY) return null;
  try {
    const url = `https://weather.googleapis.com/v1/forecast/days:lookup?key=${GOOGLE_WEATHER_API_KEY}&location.latitude=${lat}&location.longitude=${lon}&days=10&pageSize=10`;
    const response = await fetchWithTimeout(url);
    if (!response.ok) {
      console.warn(`[SunForecast] Google API error: ${response.status}`);
      return null;
    }
    const data: { forecastDays?: GoogleForecastDay[]; timeZone?: { id?: string } } = await response.json();
    if (!data.forecastDays || data.forecastDays.length === 0) return null;
    const timeZone = data.timeZone?.id;

    return data.forecastDays.map((d) => {
      const { year, month, day } = d.displayDate;
      const daytime = d.daytimeForecast;
      const precipProbability = daytime?.precipitation?.probability?.percent ?? 0;
      const sunChance = forecastToSunChance(daytime?.cloudCover ?? 0, precipProbability);
      const { sunriseTime, sunsetTime } = d.sunEvents ?? {};
      const daylightHours = sunriseTime && sunsetTime
        ? (new Date(sunsetTime).getTime() - new Date(sunriseTime).getTime()) / 3600000
        : null;
      return {
        date: `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`,
        sunChance,
        condition: sunChanceToCondition(sunChance, precipProbability),
        tempMax: Math.round(d.maxTemperature?.degrees ?? 0),
        tempMin: Math.round(d.minTemperature?.degrees ?? 0),
        sunshineHours: null,
        daylightHours: roundOrNull(daylightHours, 1),
        precipProbability,
        precipMm: roundOrNull(daytime?.precipitation?.qpf?.quantity, 1),
        windMax: roundOrNull(daytime?.wind?.speed?.value),
        windGusts: roundOrNull(daytime?.wind?.gust?.value),
        uvIndex: roundOrNull(daytime?.uvIndex),
        sunrise: formatTimeInZone(sunriseTime, timeZone),
        sunset: formatTimeInZone(sunsetTime, timeZone),
      };
    });
  } catch (error) {
    console.warn('[SunForecast] Google error:', error);
    return null;
  }
}

/** Fallback source: Open-Meteo (free, no key). */
async function fetchOpenMeteoSunForecast(lat: number, lon: number): Promise<SunForecastDay[] | null> {
  try {
    const url = `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}&daily=temperature_2m_max,temperature_2m_min,precipitation_probability_max,precipitation_sum,sunshine_duration,daylight_duration,wind_speed_10m_max,wind_gusts_10m_max,uv_index_max,sunrise,sunset&timezone=auto&forecast_days=10`;
    const response = await fetchWithTimeout(url);
    if (!response.ok) {
      console.warn(`[SunForecast] Open-Meteo error: ${response.status}`);
      return null;
    }
    const data: {
      daily?: {
        time: string[];
        temperature_2m_max: number[];
        temperature_2m_min: number[];
        precipitation_probability_max: (number | null)[];
        precipitation_sum: (number | null)[];
        sunshine_duration: (number | null)[];
        daylight_duration: number[];
        wind_speed_10m_max: (number | null)[];
        wind_gusts_10m_max: (number | null)[];
        uv_index_max: (number | null)[];
        sunrise: string[]; // local ISO, e.g. 2026-10-21T08:12
        sunset: string[];
      };
    } = await response.json();
    if (!data.daily || data.daily.time.length === 0) return null;

    // Open-Meteo's total cloud cover counts thin high cirrus that still lets the sun through,
    // so we use the share of daylight hours with sunshine instead (as "clear sky" share).
    const d = data.daily;
    return d.time.map((date, i) => {
      const sunshineSeconds = d.sunshine_duration[i] ?? 0;
      const sunshineShare = d.daylight_duration[i] > 0 ? sunshineSeconds / d.daylight_duration[i] : 0;
      const precipProbability = d.precipitation_probability_max[i] ?? 0;
      const sunChance = forecastToSunChance(100 - Math.min(100, sunshineShare * 100), precipProbability);
      return {
        date,
        sunChance,
        condition: sunChanceToCondition(sunChance, precipProbability),
        tempMax: Math.round(d.temperature_2m_max[i]),
        tempMin: Math.round(d.temperature_2m_min[i]),
        sunshineHours: roundOrNull(sunshineSeconds / 3600, 1),
        daylightHours: roundOrNull(d.daylight_duration[i] / 3600, 1),
        precipProbability,
        precipMm: roundOrNull(d.precipitation_sum[i], 1),
        windMax: roundOrNull(d.wind_speed_10m_max[i]),
        windGusts: roundOrNull(d.wind_gusts_10m_max[i]),
        uvIndex: roundOrNull(d.uv_index_max[i]),
        sunrise: d.sunrise[i]?.slice(11, 16) ?? null,
        sunset: d.sunset[i]?.slice(11, 16) ?? null,
      };
    });
  } catch (error) {
    console.warn('[SunForecast] Open-Meteo error:', error);
    return null;
  }
}

/**
 * Fetches a 10-day sun chance forecast for the given coordinates.
 * Google Weather API first, Open-Meteo as fallback. Returns null when both fail (section is hidden).
 */
export async function fetchSunForecast(lat: number, lon: number): Promise<SunForecastDay[] | null> {
  const cacheKey = `${SUN_FORECAST_CACHE_PREFIX}${lat.toFixed(2)}_${lon.toFixed(2)}`;
  try {
    const cached = await AsyncStorage.getItem(cacheKey);
    if (cached) {
      const entry: { timestamp: number; days: SunForecastDay[] } = JSON.parse(cached);
      if (Date.now() - entry.timestamp < SUN_FORECAST_CACHE_MS) return entry.days;
    }
  } catch {
    // Ignore broken cache — fetch fresh data below
  }

  const days = (await fetchGoogleSunForecast(lat, lon)) ?? (await fetchOpenMeteoSunForecast(lat, lon));
  if (!days) return null;

  try {
    await AsyncStorage.setItem(cacheKey, JSON.stringify({ timestamp: Date.now(), days }));
  } catch {
    // Cache is optional
  }
  return days;
}
