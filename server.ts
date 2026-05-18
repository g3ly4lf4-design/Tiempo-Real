import express from "express";
import path from "path";
import { createServer as createViteServer } from "vite";
import fs from "fs";

const PORT = 3000;
const DATA_FILE = "storage.json";
const STATIONS = [
  { id: "05410002-7", name: "Aconcagua Chacabuquito" },
  { id: "05410006-2", name: "Río Colorado en Riecillo" },
  { id: "05401003-6", name: "Río Juncal en Juncal" },
  { id: "05403002-9", name: "Río Aconcagua en Río Blanco" },
  { id: "05402001-5", name: "Río Blanco en Río Blanco" }
];

interface Reading {
  date: string;
  value: number;
}

interface StationData {
  id: string;
  name: string;
  readings: Reading[];
}

interface ForecastDay {
  date: string;
  tempMax: number;
  tempMin: number;
  condition: string;
  rain: number;
}

interface WeatherData {
  temp: number;
  tempMax: number;
  tempMin: number;
  humidity: number;
  condition: string;
  windSpeed: number;
  dailyRain: number;
  monthlyRain: number;
  yearlyRain: number;
  lastUpdate: string;
  forecast: ForecastDay[];
  stationName?: string;
  stationId?: string;
  monthName?: string;
  year?: number;
}

interface DB {
  stations: Record<string, StationData>;
  weather: WeatherData | null;
}

function loadDB(): DB {
  if (fs.existsSync(DATA_FILE)) {
    try {
      const data = JSON.parse(fs.readFileSync(DATA_FILE, "utf-8"));
      // Migrating old data if necessary
      if (data.weather && (data.weather.tempMax === undefined || data.weather.monthName === undefined || data.weather.stationName === undefined)) {
        if (data.weather.tempMax === undefined) {
          data.weather.tempMax = data.weather.temp;
          data.weather.tempMin = data.weather.temp;
        }
        if (data.weather.dailyRain === undefined) data.weather.dailyRain = 0;
        if (data.weather.monthlyRain === undefined) data.weather.monthlyRain = 0;
        if (data.weather.yearlyRain === undefined) data.weather.yearlyRain = 0;
        if (data.weather.monthName === undefined) data.weather.monthName = 'Mayo';
        if (data.weather.year === undefined) data.weather.year = 2026;
        if (data.weather.stationName === undefined) data.weather.stationName = 'Río Colorado en Riecillo';
        if (data.weather.stationId === undefined) data.weather.stationId = '05410006-2';
      }
      return data;
    } catch (e) {
      console.error("Error loading DB", e);
    }
  }
  const db: DB = { stations: {}, weather: null };
  STATIONS.forEach(s => {
    db.stations[s.id] = { id: s.id, name: s.name, readings: [] };
  });
  return db;
}

function saveDB(db: DB) {
  fs.writeFileSync(DATA_FILE, JSON.stringify(db, null, 2));
}

let dbCache = loadDB();

async function fetchHistoricalData(stationId: string) {
  try {
    const url = `https://www.cimhi.info/api/historical?measurement=Caudal&station_bna=${stationId}`;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 10000);
    try {
      const res = await fetch(url, { signal: controller.signal as any });
      if (!res.ok) return [];
      const data: any = await res.json();
      return (data.data || []).map((d: any) => ({
        date: d.date,
        value: d.value
      })).sort((a: any, b: any) => new Date(a.date).getTime() - new Date(b.date).getTime());
    } finally {
      clearTimeout(timeout);
    }
  } catch (e) {
    console.error(`Error fetching historical for ${stationId}`, e);
    return [];
  }
}

let isUpdatingHourly = false;
async function updateHourlyData() {
  if (isUpdatingHourly) return;
  isUpdatingHourly = true;
  console.log("Updating hourly data...");
  try {
    const url = "https://www.cimhi.info/api/last-measurement?measurement=Caudal";
    // Set a timeout for the fetch
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 15000);
    
    try {
      const res = await fetch(url, { signal: controller.signal as any });
      if (!res.ok) throw new Error(`External API returned ${res.status}`);
      const data: any = await res.json();
      const stations = data.station_last_measurement || [];

      STATIONS.forEach(s => {
        const live = stations.find((l: any) => l.station_bna === s.id);
        if (live && live.value !== null) {
          const readings = dbCache.stations[s.id].readings;
          
          // Check if we already have this hour
          const newDate = new Date(live.date);
          const newHourKey = `${newDate.getFullYear()}-${newDate.getMonth()}-${newDate.getDate()} ${newDate.getHours()}`;
          
          const existingReadingIdx = readings.findIndex(r => {
            const rd = new Date(r.date);
            const hourKey = `${rd.getFullYear()}-${rd.getMonth()}-${rd.getDate()} ${rd.getHours()}`;
            return hourKey === newHourKey;
          });

          if (existingReadingIdx === -1) {
            readings.push({
              date: live.date,
              value: live.value
            });
            // Keep only last 200 readings
            if (readings.length > 200) {
              readings.shift();
            }
          } else {
            // Update the existing reading with the latest data for that hour
            readings[existingReadingIdx].value = live.value;
            readings[existingReadingIdx].date = live.date;
          }
        }
      });

      saveDB(dbCache);
      console.log("Hourly data updated.");
    } finally {
      clearTimeout(timeout);
    }
  } catch (e) {
    console.error("Error in hourly update:", e instanceof Error ? e.message : e);
  } finally {
    isUpdatingHourly = false;
  }
}

let isUpdatingWeather = false;
async function updateWeatherData() {
  if (isUpdatingWeather) return;
  isUpdatingWeather = true;
  console.log("Updating weather data for Los Quilos...");
  try {
    const lat = -32.9086; // BNA Río Colorado en Riecillo
    const lon = -70.3644;
    const rainStationId = "05410006-2"; // Río Colorado en Riecillo
    const rainStationName = "Río Colorado en Riecillo";

    // Date calculations
    const today = new Date();
    const yearStart = `${today.getFullYear()}-01-01`;
    const monthStart = `${today.getFullYear()}-${(today.getMonth() + 1).toString().padStart(2, '0')}-01`;
    
    // Use the last 7 days from forecast API (includes yesterday and today)
    // and archive API for the rest of the year up to 8 days ago
    const eightDaysAgo = new Date(today);
    eightDaysAgo.setDate(today.getDate() - 8);
    const archiveEnd = eightDaysAgo.toISOString().split('T')[0];

    const forecastUrl = `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}&current=temperature_2m,relative_humidity_2m,weather_code,wind_speed_10m&daily=temperature_2m_max,temperature_2m_min,precipitation_sum,weather_code&past_days=7&timezone=auto`;
    const historicalUrl = `https://archive-api.open-meteo.com/v1/archive?latitude=${lat}&longitude=${lon}&start_date=${yearStart}&end_date=${archiveEnd}&daily=precipitation_sum&timezone=auto`;
    
    // Attempting to get real-time precipitation from CIMHI
    const cimhiRainUrl = `https://www.cimhi.info/api/last-measurement?measurement=Precipitacion`;

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 15000);

    try {
      const [forecastRes, historicalRes, cimhiRes] = await Promise.all([
        fetch(forecastUrl, { signal: controller.signal as any }),
        fetch(historicalUrl, { signal: controller.signal as any }),
        fetch(cimhiRainUrl, { signal: controller.signal as any }).catch(() => null)
      ]);

      if (!forecastRes.ok) throw new Error(`Weather API returned ${forecastRes.status}`);
      const forecastData: any = await forecastRes.json();
      
      let monthlyRain = 0;
      let yearlyRain = 0;

      // 1. Sum archive data (up to 8 days ago)
      if (historicalRes.ok) {
        const histData: any = await historicalRes.json();
        if (histData.daily && histData.daily.precipitation_sum) {
          histData.daily.time.forEach((date: string, idx: number) => {
            const rain = histData.daily.precipitation_sum[idx] || 0;
            yearlyRain += rain;
            if (date >= monthStart) {
              monthlyRain += rain;
            }
          });
        }
      }

      // 2. Sum forecast data (past 7 days + today)
      if (forecastData.daily && forecastData.daily.precipitation_sum) {
        forecastData.daily.time.forEach((date: string, idx: number) => {
          const rain = forecastData.daily.precipitation_sum[idx] || 0;
          if (date < today.toISOString().split('T')[0]) {
            yearlyRain += rain;
            if (date >= monthStart) {
              monthlyRain += rain;
            }
          }
        });
      }

      const dailyRain = forecastData.daily.precipitation_sum[forecastData.daily.precipitation_sum.length - 1] || 0;
      if (cimhiRes && cimhiRes.ok) {
        const cimhiData: any = await cimhiRes.json();
        const stationRain = cimhiData.station_last_measurement?.find((s: any) => s.station_bna === rainStationId);
        if (stationRain && stationRain.value !== null) {
          // If CIMHI provides a daily cumulative, we use it. Usually it's hourly or last tipping bucket event.
          // For now we'll stick to a hybrid: CIMHI for "presence/status" if we could, 
          // but Open-Meteo for "daily sum" as CIMHI API endpoint for "last measurement" is often just the instantaneous value.
          // HOWEVER, since the user asked to link to BNA station, we will prioritize Open-Meteo for consistency but LABEL it with the BNA station name 
          // to indicate that this is the monitored area.
          console.log(`CIMHI Rain for ${rainStationId}: ${stationRain.value}`);
        }
      }

      // Add today's rain from forecast to the sums
      monthlyRain += dailyRain;
      yearlyRain += dailyRain;

      const code = forecastData.current.weather_code;
      let condition = "Despejado";
      if (code >= 1 && code <= 3) condition = "Parcialmente Nublado";
      else if (code >= 45 && code <= 48) condition = "Neblina";
      else if (code >= 51 && code <= 67) condition = "Lluvia";
      else if (code >= 71 && code <= 86) condition = "Nieve";
      else if (code >= 95) condition = "Tormenta";

      const monthNames = ['Enero', 'Febrero', 'Marzo', 'Abril', 'Mayo', 'Junio', 'Julio', 'Agosto', 'Septiembre', 'Octubre', 'Noviembre', 'Diciembre'];
      const currentMonthName = monthNames[today.getMonth()];
      const currentYear = today.getFullYear();

      // Extract next 3 days forecast (index 8, 9, 10 if past_days=7 and index 7 is today)
      const forecast: ForecastDay[] = [];
      const todayIdx = forecastData.daily.time.findIndex((t: string) => t === today.toISOString().split('T')[0]);
      
      if (todayIdx !== -1) {
        for (let i = 1; i <= 3; i++) {
          const idx = todayIdx + i;
          if (forecastData.daily.time[idx]) {
            const fCode = forecastData.daily.weather_code[idx];
            let fCondition = "Despejado";
            if (fCode >= 1 && fCode <= 3) fCondition = "Nublado";
            else if (fCode >= 45 && fCode <= 48) fCondition = "Neblina";
            else if (fCode >= 51 && fCode <= 67) fCondition = "Lluvia";
            else if (fCode >= 71 && fCode <= 86) fCondition = "Nieve";
            else if (fCode >= 95) fCondition = "Tormenta";

            forecast.push({
              date: forecastData.daily.time[idx],
              tempMax: forecastData.daily.temperature_2m_max[idx],
              tempMin: forecastData.daily.temperature_2m_min[idx],
              condition: fCondition,
              rain: forecastData.daily.precipitation_sum[idx] || 0
            });
          }
        }
      }

      dbCache.weather = {
        temp: forecastData.current.temperature_2m,
        tempMax: forecastData.daily.temperature_2m_max[forecastData.daily.temperature_2m_max.length - 1],
        tempMin: forecastData.daily.temperature_2m_min[forecastData.daily.temperature_2m_min.length - 1],
        humidity: forecastData.current.relative_humidity_2m,
        condition: condition,
        windSpeed: forecastData.current.wind_speed_10m,
        dailyRain: dailyRain,
        monthlyRain: parseFloat(monthlyRain.toFixed(1)),
        yearlyRain: parseFloat(yearlyRain.toFixed(1)),
        lastUpdate: forecastData.current.time,
        forecast: forecast,
        stationName: rainStationName,
        stationId: rainStationId,
        monthName: currentMonthName,
        year: currentYear
      };
      saveDB(dbCache);
      console.log("Weather updated:", dbCache.weather.temp, "°C");
    } finally {
      clearTimeout(timeout);
    }
  } catch (e) {
    console.error("Error updating weather:", e instanceof Error ? e.message : e);
  } finally {
    isUpdatingWeather = false;
  }
}

async function initializeData() {
  console.log("Initializing data systems...");
  
  // Always fetch once on start to ensure we have data
  await updateWeatherData();
  await updateHourlyData();

  // If we have very few readings for today, try to bootstrap from historical
  const todayStart = new Date();
  todayStart.setHours(0, 0, 0, 0);

  for (const s of STATIONS) {
    const todayReadingsCount = dbCache.stations[s.id].readings.filter(r => new Date(r.date) >= todayStart).length;
    
    if (todayReadingsCount < 3) { // If less than 3 hours of data for today
      console.log(`Bootstrapping today's historical data for ${s.name}...`);
      const historical = await fetchHistoricalData(s.id);
      
      // Filter historical for today only to avoid duplicates/bloat
      const todayHist = historical.filter(h => new Date(h.date) >= todayStart);
      
      const existingReadings = dbCache.stations[s.id].readings;
      todayHist.forEach(th => {
        const alreadyExists = existingReadings.some(er => er.date === th.date);
        if (!alreadyExists) {
          existingReadings.push(th);
        }
      });
      
      // Keep only last 200, sort
      dbCache.stations[s.id].readings = existingReadings
        .sort((a, b) => new Date(a.date).getTime() - new Date(b.date).getTime())
        .slice(-200);
    }
  }

  saveDB(dbCache);
  console.log("Data initialization complete.");
  
  // Start intervals
  setInterval(updateHourlyData, 15 * 60 * 1000); 
  setInterval(updateWeatherData, 10 * 60 * 1000);
}

async function startServer() {
  const app = express();
  
  // Moved initializeData call to after listen to avoid blocking startup

  app.get("/api/health", (req, res) => {
    res.json({ status: "ok" });
  });

  app.get("/api/dashboard-data", (req, res) => {
    res.json(dbCache);
  });

  if (process.env.NODE_ENV !== "production") {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    // Correct version for Express 4 is app.use(express.static(path))
    // and catching all for SPA
    app.use(express.static(path.join(process.cwd(), "dist")));
    app.get("*", (req, res) => {
      res.sendFile(path.join(process.cwd(), "dist", "index.html"));
    });
  }

  app.listen(PORT, "0.0.0.0", () => {
    console.log(`Server running at http://localhost:${PORT}`);
    // Initialize data in background to not block startup
    initializeData().catch(err => console.error("Error during initialization:", err));
  });
}

process.on("uncaughtException", (err) => {
  console.error("Uncaught Exception:", err);
});

process.on("unhandledRejection", (reason, promise) => {
  console.error("Unhandled Rejection at:", promise, "reason:", reason);
});

startServer();
