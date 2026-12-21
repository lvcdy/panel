import { WEATHER_API_KEY, WEATHER_API_URL } from "../config";
import { buildWeatherRequestUrl, FALLBACK_WEATHER_TEXT } from "./format";
import { getBrowserLocation } from "./location";
import type { WeatherApiResponse, WeatherSummary } from "./types";
import { formatWeatherSummary } from "./format";

const WEATHER_TIMEOUT_MS = 30_000;

export const fetchWeatherSummary = async (): Promise<WeatherSummary> => {
    const { location, label } = await getBrowserLocation();

    // 用 AbortController 而非 AbortSignal.timeout：兼容旧版 Safari 等浏览器。
    const controller = new AbortController();
    const timeoutId = window.setTimeout(
        () => controller.abort(),
        WEATHER_TIMEOUT_MS,
    );

    try {
        const res = await fetch(
            buildWeatherRequestUrl(WEATHER_API_URL, WEATHER_API_KEY, location).toString(),
            {
                cache: "no-store",
                signal: controller.signal,
            },
        );

        if (!res.ok) {
            throw new Error(`HTTP ${res.status}`);
        }

        const data = (await res.json()) as WeatherApiResponse;
        const result = data.results?.[0];
        return result
            ? formatWeatherSummary(result, label)
            : { text: FALLBACK_WEATHER_TEXT };
    } finally {
        window.clearTimeout(timeoutId);
    }
};
