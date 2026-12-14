/**
 * Shape of a webcam vision result. The analysis runs on the server (ingestor/webcamAnalyzer.ts);
 * the web reads its results through useWebcamVisionData and keeps them in the stores.
 */

/** Weather conditions detected from webcam image */
export interface VisionWeatherConditions {
  /** Sky condition: clear, partly_cloudy, overcast, fog, rain, storm */
  sky: 'clear' | 'partly_cloudy' | 'overcast' | 'fog' | 'rain' | 'storm' | 'night' | 'unknown';
  /** Estimated visibility: good (>10km), moderate (1-10km), poor (<1km) */
  visibility: 'good' | 'moderate' | 'poor';
  /** Is precipitation visible? */
  precipitation: boolean;
  /** Is fog/mist visible? */
  fogVisible: boolean;
  /** Cloud types if identifiable */
  cloudType: string | null;
  /** Sea state description in Spanish */
  seaState: string | null;
  /** Light conditions: bright, diffuse, dim, dark */
  light: 'bright' | 'diffuse' | 'dim' | 'dark' | null;
  /** Brief weather description in Spanish */
  weatherDescription: string;
}

export interface WebcamVisionResult {
  spotId: string;
  webcamLabel: string;
  beaufort: number;            // 0-7 estimated Beaufort scale
  beaufortLabel: string;       // "Calma", "Ventolina", "Flojito", etc.
  windEstimateKt: number;      // Estimated wind in knots from Beaufort
  confidence: 'high' | 'medium' | 'low';
  description: string;         // LLM's description of water surface
  /** Multi-parameter weather analysis from vision */
  weather: VisionWeatherConditions;
  rawResponse: string;         // Full LLM response for debugging
  imageUrl: string;
  analyzedAt: Date;
  providerUsed: string;        // 'lmstudio' | 'deepseek' | 'ollama' | 'claude' | 'gemini'
  latencyMs: number;
}
